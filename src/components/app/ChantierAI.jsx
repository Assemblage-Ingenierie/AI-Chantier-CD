import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { DA } from '../../lib/constants.js';
import { Ic } from '../ui/Icons.jsx';
import { useProjets } from '../../hooks/useProjets.js';
import { useBrandingLogo } from '../../lib/branding.js';
import { fetchRemoteTimestamps, getPersistedDeletedIds } from '../../lib/storage.js';
import { diffBackup } from '../../lib/backupDiff.js';
import { getDeletedIds } from '../../lib/tombstones.js';
import BackupDiffPanel from '../ui/BackupDiffPanel.jsx';
import { processDriveQueue } from '../../lib/driveUpload.js';
import { initPhotoUploadQueue, subscribePendingUploads } from '../../lib/photoUploadQueue.js';
import AdminPanel from '../auth/AdminPanel.jsx';
import AccountModal, { isProfileIncomplete } from '../auth/AccountModal.jsx';
import PresenceBubbles from '../ui/PresenceBubbles.jsx';
import { startPresence, stopPresence, setPresenceLocation } from '../../lib/presence.js';
import { projectMatchesInitials } from '../../lib/profile.js';
import { isProjectOfflineEnabled, purgeProjectOffline } from '../../lib/offlineCache.js';
import SettingsModal from '../ui/SettingsModal.jsx';
import ContactsManagerModal from '../vue/ContactsManagerModal.jsx';
import Dashboard from '../dashboard/Dashboard.jsx';
import NewProjet from '../dashboard/NewProjet.jsx';
import EditProjet from '../dashboard/EditProjet.jsx';
import VueProjet from './VueProjet.jsx';
import VisitesScreen from './VisitesScreen.jsx';
import { captureReviewLink, clearReviewLink } from '../../lib/reviewRequest.js';
import { isGameMode, setGameMode as setCostarGame, canUseGameMode, setFanAvatar } from '../../lib/costarRewards.js';

export default function ChantierAI({ profile, session, onLogout, onProfileSaved }) {
  // Logo wordmark complet — utiliser le PNG HD local pour éviter qu'un fichier
  // Supabase incorrect (e.g. sigle uploadé sur le path du logo) ne casse le header.
  const headerLogoUrl = '/logo_Ai_rouge_HD.png';
  const logoUrl = useBrandingLogo();
  const [syncStatus, setSyncStatus] = useState('ok');
  const [showAdmin, setShowAdmin] = useState(false);
  const [showAccount, setShowAccount] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showContacts, setShowContacts] = useState(false);
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [showNew, setShowNew] = useState(false);
  const [editTarget, setEditTarget] = useState(null);
  const [ouvert, setOuvert] = useState(null);
  const [selectedVisiteId, setSelectedVisiteId] = useState(null);
  // LIEN DE RELECTURE (#relire=<projet>.<visite>, email « Faire relire », demande Thomas 24/11) :
  // capturé au démarrage (gardé le temps de la session si la connexion passe avant), puis la
  // visite s'ouvre sur l'onglet Rapport dès que les projets sont chargés.
  const pendingOpenRef = useRef(undefined);
  if (pendingOpenRef.current === undefined) pendingOpenRef.current = captureReviewLink();
  const [openTab, setOpenTab] = useState(null);

  const { projets, updateProjet, deleteProjet, deletePlanFromLibrary, addProjet, hydrated, remoteLoaded, loadError, hydratePhotos, hydratePlans, hydratePlanLibrary, undo, canUndo, refreshNow, backupRecovery, restoreFromBackup, dismissBackupRecovery,
    dirtyProjectIds, syncPaused, setVisitMode, pinnedVisites, pinVisite, unpinVisite, precacheProjectOffline, syncPendingNow, restoreObservation, restoreZoneAnnotations, restoreZone, restoreLostAnnots, restoreItemText, restoreStoragePhotos, syncOpenProject, restoreDeletedPlans, unhidePlansInVisit } = useProjets(setSyncStatus);
  // Différences sauvegarde ↔ projets (recalculées sur l'état ACTUEL) : seulement ce qui peut
  // vraiment être remis ; les projets / éléments supprimés volontairement ne sont pas proposés.
  const [backupDiffOpen, setBackupDiffOpen] = useState(false);
  const backupGroups = useMemo(() => {
    const data = backupRecovery?.snapshot?.data;
    if (!Array.isArray(data)) return [];
    let deletedProjects = new Set();
    try { deletedProjects = new Set(getPersistedDeletedIds() || []); } catch { /* ignore */ }
    const tomb = { item: getDeletedIds('item') || new Set(), loc: getDeletedIds('loc') || new Set() };
    return (backupRecovery.lost || [])
      .filter(l => !deletedProjects.has(l.id))
      .map(l => {
        const sp = data.find(p => p?.id === l.id);
        const cp = projets.find(p => p.id === l.id) || null;
        return { projectId: l.id, nom: l.nom || sp?.nom || '', entries: sp ? diffBackup(sp, cp, tomb) : [] };
      })
      .filter(g => g.entries.some(e => !e.info));
  }, [backupRecovery, projets]);
  const [splashTimedOut, setSplashTimedOut] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await refreshNow();
      // Re-hydrate plan library + plan blobs (force) to refresh missing/stale plan backgrounds
      // when a project is open — corrige les plans gris après synchro depuis un autre appareil.
      if (ouvert) {
        const lm = await hydratePlanLibrary(ouvert.id, { force: true });
        await hydratePlans(ouvert.id, lm, { force: true });
      }
    } finally { setRefreshing(false); }
  };

  // Travail à plusieurs (lib/presence.js) : présence + mises à jour en direct du projet ouvert.
  const presenceUserId = session?.user?.id || null;
  useEffect(() => {
    if (!presenceUserId) return undefined;
    const meta = session?.user?.user_metadata || {};
    startPresence(profile, presenceUserId, meta.avatar_url || meta.picture || null); // photo du compte Google
    // Costar « Fan-club officiel » : la photo de Thomas, gardée sur son propre appareil.
    if (canUseGameMode(session?.user?.email)) setFanAvatar(meta.avatar_url || meta.picture || null);
    return () => { stopPresence(); };
  }, [presenceUserId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setPresenceLocation({ projectId: ouvert?.id ?? null, itemId: null });
    if (ouvert?.id) syncOpenProject(ouvert.id);
  }, [ouvert?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // File d'upload photos : reprend les envois en attente (photos prises sur site dont
  // l'upload a été interrompu) dès l'ouverture de l'app, puis au retour en ligne/premier plan.
  useEffect(() => { initPhotoUploadQueue(); }, []);
  // Game mode Costar réservé au compte de Thomas : coupé si un autre compte utilise cet appareil.
  const userEmail = profile?.email || session?.user?.email || '';
  useEffect(() => { if (userEmail && !canUseGameMode(userEmail) && isGameMode()) setCostarGame(false); }, [userEmail]);

  // Filet hors-ligne (retour Thomas) : dès que la file d'upload se VIDE (tous les fichiers photos
  // partis vers Storage, connexion revenue), on force une sauvegarde distante des projets modifiés
  // → les LIGNES en base (item_photos + items) s'écrivent même si le téléphone avait été mis en
  // poche avant la sauvegarde débouncée. Sans ça, le fichier existait dans Storage mais sans
  // référence en base → invisible sur les autres appareils.
  useEffect(() => {
    let prev = 0;
    return subscribePendingUploads((n) => {
      if (prev > 0 && n === 0) syncPendingNow();
      prev = n;
    });
  }, [syncPendingNow]);

  // Fiabilité version NAVIGATEUR non installée (retour Thomas : rollbacks de photos chez Pierre
  // qui utilise le SITE et pas l'app installée). Un onglet Safari/Chrome non installé peut voir
  // son stockage local EFFACÉ par le téléphone (ITP iOS, pression mémoire). Au passage en
  // arrière-plan (l'utilisateur quitte / change d'app), on POUSSE immédiatement les modifs en
  // attente vers le serveur — photos incluses — pendant qu'on a encore le réseau. Ainsi, si le
  // cache local est effacé ensuite, rien n'est perdu : le serveur fait foi, tout se recharge à
  // la réouverture. syncPendingNow est déjà optimiste + restauration en cas d'échec (zéro risque).
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden' && navigator.onLine) {
        try { syncPendingNow(); } catch {}
      }
    };
    document.addEventListener('visibilitychange', onHide);
    return () => document.removeEventListener('visibilitychange', onHide);
  }, [syncPendingNow]);

  // ── Pré-téléchargement HORS-LIGNE automatique des projets de l'ingénieur ──
  // Une fois les données chargées et les initiales connues : télécharge en arrière-plan
  // (données + plans + photos) chaque projet ACTIF « à moi » dont le switch hors-ligne est
  // activé (Paramètres). Séquentiel, best-effort, une seule passe par session. Objectif :
  // arriver sur un chantier sans réseau avec TOUT son projet disponible.
  const precacheRanRef = useRef(false);
  useEffect(() => {
    if (precacheRanRef.current) return;
    if (!remoteLoaded || !navigator.onLine) return;
    const initials = (profile?.initials || '').trim();
    if (!initials) return;
    const mine = projets.filter(p => p.statut !== 'archive'
      && projectMatchesInitials(p, initials) && isProjectOfflineEnabled(p.id));
    if (!mine.length) return;
    precacheRanRef.current = true;
    (async () => {
      for (const p of mine) {
        try { await precacheProjectOffline(p.id); } catch { /* best-effort */ }
      }
    })();
  }, [remoteLoaded, projets, profile?.initials]); // eslint-disable-line react-hooks/exhaustive-deps

  // Vérifie toutes les 30s s'il y a des utilisateurs en attente d'approbation (admin only).
  // Suspendu quand l'app est en arrière-plan → pas de réveil réseau inutile (batterie).
  useEffect(() => {
    if (profile?.role !== 'admin') return;
    let interval = null;
    const check = async () => {
      try {
        const { getSupabase } = await import('../../supabase.js');
        const sb = await getSupabase();
        const { count } = await sb.from('aichantier_profiles').select('*', { count: 'exact', head: true }).eq('is_approved', false);
        setPendingCount(count ?? 0);
      } catch {}
    };
    const start = () => { if (interval == null) interval = setInterval(check, 30000); };
    const stop  = () => { if (interval != null) { clearInterval(interval); interval = null; } };
    const onVis = () => {
      if (document.visibilityState === 'visible') { check(); start(); }
      else stop();
    };
    if (document.visibilityState === 'visible') { check(); start(); }
    document.addEventListener('visibilitychange', onVis);
    return () => { stop(); document.removeEventListener('visibilitychange', onVis); };
  }, [profile?.role]);
  const [undoToast, setUndoToast] = useState(null);
  const [isOnline, setIsOnline] = useState(() => navigator.onLine);

  // Process queued Drive uploads when app loads or connection is restored
  useEffect(() => {
    processDriveQueue();
    window.addEventListener('online', processDriveQueue);
    // Retour au premier plan (téléphone sorti de la poche) : on vide aussi la file Drive.
    const onVis = () => { if (document.visibilityState === 'visible') processDriveQueue(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { window.removeEventListener('online', processDriveQueue); document.removeEventListener('visibilitychange', onVis); };
  }, []);

  const [staleIds, setStaleIds] = useState(new Set());
  const projetsRef = useRef(projets);
  useEffect(() => { projetsRef.current = projets; }, [projets]);

  // Poll léger toutes les 60s pour détecter les MàJ distantes — MAIS uniquement quand l'app
  // est VISIBLE. En arrière-plan (écran verrouillé, autre app), on suspend l'intervalle :
  // aucun réveil réseau inutile → économie de batterie (retour Thomas : « l'appli défonce ma
  // batterie »). On relance un check immédiat au retour au premier plan pour rester à jour.
  useEffect(() => {
    if (!remoteLoaded) return;
    let iv = null;
    const check = async () => {
      try {
        const ts = await fetchRemoteTimestamps();
        const s = new Set();
        for (const r of ts) {
          const local = projetsRef.current.find(p => p.id === r.id);
          if (local && r.updated_at && local.updatedAt && r.updated_at > local.updatedAt) s.add(r.id);
        }
        // Ne mettre à jour QUE si l'ensemble change réellement → évite un re-render de tout
        // l'arbre toutes les 60 s / à chaque focus (churn inutile, et zéro effet de bord pendant
        // la frappe). setState avec une nouvelle Set identique re-rendait à chaque tick.
        setStaleIds(prev => {
          if (prev.size === s.size && [...s].every(id => prev.has(id))) return prev;
          return s;
        });
      } catch {}
    };
    const start = () => { if (iv == null) iv = setInterval(check, 60_000); };
    const stop  = () => { if (iv != null) { clearInterval(iv); iv = null; } };
    const onVis = () => {
      if (document.visibilityState === 'visible') { check(); start(); }
      else stop();
    };
    // Démarrage : seulement si visible (au montage l'app est au premier plan en pratique)
    if (document.visibilityState === 'visible') { check(); start(); }
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', check);
    return () => { stop(); document.removeEventListener('visibilitychange', onVis); window.removeEventListener('focus', check); };
  }, [remoteLoaded]);

  useEffect(() => {
    const goOnline  = () => setIsOnline(true);
    const goOffline = () => setIsOnline(false);
    window.addEventListener('online',  goOnline);
    window.addEventListener('offline', goOffline);
    return () => { window.removeEventListener('online', goOnline); window.removeEventListener('offline', goOffline); };
  }, []);
  const undoToastRef = useRef(null);

  // --- Navigation arrière (swipe iOS / bouton Android) ---
  const ouvertRef = useRef(ouvert);
  const selectedVisiteIdRef = useRef(selectedVisiteId);
  // useLayoutEffect : met à jour les refs IMMÉDIATEMENT après le rendu (sync),
  // évite que le handler popstate lise des valeurs obsolètes juste après un setState
  React.useLayoutEffect(() => { ouvertRef.current = ouvert; }, [ouvert]);
  React.useLayoutEffect(() => { selectedVisiteIdRef.current = selectedVisiteId; }, [selectedVisiteId]);

  // Lien de relecture reçu : ouvre l'affaire + la visite (onglet Rapport) dès que possible.
  useEffect(() => {
    const r = pendingOpenRef.current;
    if (!r || !hydrated) return;
    const p = projets.find(x => x.id === r.projetId);
    if (!p) {
      // Projet introuvable même après le chargement serveur (pas d'accès / supprimé) : on oublie.
      if (remoteLoaded) { pendingOpenRef.current = null; clearReviewLink(); }
      return;
    }
    pendingOpenRef.current = null;
    clearReviewLink();
    setOuvert(p);
    hydratePlanLibrary(p.id).then(lm => hydratePlans(p.id, lm));
    if (r.visiteId && (p.visites || []).some(v => v.id === r.visiteId)) { setOpenTab('rapport'); setSelectedVisiteId(r.visiteId); }
  }, [hydrated, remoteLoaded, projets]); // eslint-disable-line react-hooks/exhaustive-deps

  // L'onglet Rapport n'est imposé qu'à la visite ouverte par le lien (pas aux suivantes).
  useEffect(() => { if (openTab && selectedVisiteId) setOpenTab(null); }, [openTab, selectedVisiteId]);

  // Lazy loading photos : charger uniquement la visite sélectionnée
  useEffect(() => {
    if (ouvert && selectedVisiteId) {
      hydratePhotos(ouvert.id, selectedVisiteId);
    }
  }, [selectedVisiteId, ouvert?.id]);
  const childBackHandler = useRef(null); // fn() → true si le modal a géré le retour

  const setBackHandler = useCallback((fn) => { childBackHandler.current = fn; }, []);

  // ── Gestion du retour arrière + DIAGNOSTIC (#navdebug) ─────────────────────
  // Buffer de sentinelles modéré, protégé par try/catch (Chrome throttle pushState
  // à ~100 appels/30s → au-delà il LÈVE une exception). Diagnostic activable via
  // l'URL #navdebug pour observer le comportement réel sur appareil (history.length,
  // popstate, exceptions pushState) — impossible à reproduire hors Android PWA.
  // Activation robuste : #navdebug dans l'URL (persisté en localStorage car la PWA se
  // relance toujours sur "/" sans le hash) OU flag localStorage déjà posé. #navdebugoff coupe.
  const [navDebugOn, setNavDebugOn] = useState(() => {
    try {
      const h = window.location.hash || '';
      if (h.includes('navdebugoff')) { localStorage.removeItem('_navdebug'); return false; }
      if (h.includes('navdebug')) { localStorage.setItem('_navdebug', '1'); return true; }
      return localStorage.getItem('_navdebug') === '1';
    } catch { return false; }
  });
  useEffect(() => {
    const onHash = () => {
      const h = window.location.hash || '';
      if (h.includes('navdebugoff')) { try { localStorage.removeItem('_navdebug'); } catch {} setNavDebugOn(false); }
      else if (h.includes('navdebug')) { try { localStorage.setItem('_navdebug', '1'); } catch {} setNavDebugOn(true); }
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  // Activation alternative : 5 taps rapides sur le coin haut-gauche (marche dans la PWA
  // installée, sans manipuler l'URL). Bascule le diagnostic et persiste le flag.
  // ⚠️ Écoute PASSIVE au niveau window (capture) : AUCUN élément posé sur le coin. L'ancienne
  // zone invisible (div fixe 44×44, z-index 100000) recouvrait le bouton « ← Retour » des écrans
  // projet/visite → le retour ne répondait plus sur mobile (diag 30/11). Ici le tap continue
  // vers le bouton situé dessous ; on ne fait que compter.
  const tapCntRef = useRef(0);
  const tapTimerRef = useRef(null);
  const onDebugTap = useCallback(() => {
    tapCntRef.current += 1;
    clearTimeout(tapTimerRef.current);
    tapTimerRef.current = setTimeout(() => { tapCntRef.current = 0; }, 1500);
    if (tapCntRef.current >= 5) {
      tapCntRef.current = 0;
      setNavDebugOn(on => {
        const next = !on;
        try { next ? localStorage.setItem('_navdebug', '1') : localStorage.removeItem('_navdebug'); } catch {}
        return next;
      });
    }
  }, []);
  useEffect(() => {
    const onCornerTap = (e) => { if (e.clientX <= 44 && e.clientY <= 44) onDebugTap(); };
    window.addEventListener('pointerup', onCornerTap, true);
    return () => window.removeEventListener('pointerup', onCornerTap, true);
  }, [onDebugTap]);

  // Journal PERSISTANT (localStorage) → survit à la fermeture de l'app, pour voir le retour
  // qui ferme. `i=` = position réelle dans l'historique (Navigation API). Un « mount » au
  // milieu de la séquence = un rechargement (reset) intempestif.
  const [navDebug, setNavDebug] = useState(() => {
    try { return JSON.parse(localStorage.getItem('_navlog') || '[]'); } catch { return []; }
  });
  const logNav = useCallback((msg) => {
    if (!navDebugOn) return;
    const idx = (typeof window !== 'undefined' && window.navigation?.currentEntry) ? window.navigation.currentEntry.index : '?';
    const line = `${new Date().toISOString().slice(17, 23)} ${msg} H=${history.length} i=${idx}`;
    setNavDebug(d => {
      const next = [...d.slice(-19), line];
      try { localStorage.setItem('_navlog', JSON.stringify(next)); } catch {}
      return next;
    });
  }, [navDebugOn]);

  const armBuffer = useCallback((n) => {
    let pushed = 0;
    for (let i = 0; i < n; i++) {
      try { history.pushState({ pwaSentinel: true }, ''); pushed++; }
      catch (e) { logNav(`pushState THREW @${i} ${e.name}`); break; }
    }
    return pushed;
  }, [logNav]);

  useEffect(() => {
    // Un premier tampon est déjà armé au chargement du module (main.jsx) — on complète
    // seulement (25 + 10 = 35 pushState au démarrage, loin du throttle Chrome ~100/30s).
    try { history.replaceState({ pwaSentinel: true }, ''); } catch { /* noop */ }
    const p = armBuffer(10);
    logNav(`mount armed=${p}`);

    // Android peut vider l'historique lors d'une mise en arrière-plan (BFCache / freeze).
    // On réarme dès que la page redevient visible ou est restaurée depuis BFCache.
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        const r = armBuffer(10);
        logNav(`rearm-visible=${r}`);
      }
    };
    const onPageShow = (e) => {
      if (e.persisted) { const r = armBuffer(10); logNav(`rearm-pageshow=${r}`); }
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [armBuffer, logNav]);

  // ── Contournement « History Manipulation Intervention » (Chrome Android) ──────
  // Chrome SAUTE les entrées d'historique créées SANS interaction utilisateur (protection
  // anti-piégeage) : le tampon armé au chargement est ignoré, et le réarmement fait PENDANT
  // le popstate ne compte pas non plus (l'appui sur le bouton système n'est pas une
  // interaction sur la page). Diagnostic sur l'appareil de Thomas : 1er retour OK (consomme
  // l'unique entrée « légitime » du dernier tap), 2e retour → plus rien de non-sautable →
  // l'app se FERME (« mount » au milieu du journal). Correctif : chaque tap dépose une
  // RAFALE de 3 sentinelles (couvertes par la même activation utilisateur) → on survit à
  // 3 retours rapides d'affilée par tap, et chaque nouveau tap regarnit le tampon.
  // Throttle 1200ms → ≤ 75 pushState/30s, sous le plafond Chrome (~100/30s).
  useEffect(() => {
    let last = 0;
    const onDown = () => {
      const now = Date.now();
      if (now - last < 1200) return;
      last = now;
      try {
        for (let i = 0; i < 3; i++) history.pushState({ pwaSentinel: true }, '');
      } catch { /* throttle atteint — noop */ }
    };
    document.addEventListener('pointerdown', onDown, { capture: true, passive: true });
    return () => document.removeEventListener('pointerdown', onDown, { capture: true });
  }, []);

  useEffect(() => {
    let _lastNav = 0;
    // Navigation arrière DANS l'app : modal → visite → projet → accueil (jamais de sortie).
    const doBack = (src) => {
      logNav(`${src} ouv=${!!ouvertRef.current} vis=${!!selectedVisiteIdRef.current} child=${!!childBackHandler.current}`);
      // Debounce COURT (100ms) : filtre uniquement les doublons d'événements. L'ancien 350ms
      // « avalait » les appuis rapides : Chrome consommait quand même ses crédits anti-retour
      // sans que l'app ne navigue → 3 appuis vite = 1 seul écran reculé PUIS fermeture. Avec
      // 100ms, chaque appui recule d'un écran : quand les crédits s'épuisent, on est déjà à
      // l'accueil, où le retour qui ferme est le comportement Android standard.
      const now = Date.now();
      if (now - _lastNav < 100) { logNav('debounced'); return; }
      _lastNav = now;
      if (childBackHandler.current?.()) {
        logNav('child handled');
      } else if (selectedVisiteIdRef.current) {
        setSelectedVisiteId(null); logNav('-> visite=null');
      } else if (ouvertRef.current) {
        setOuvert(null); logNav('-> ouvert=null');
      } else {
        logNav('rien à dépiler (racine)');
      }
    };

    // ── Voie PRINCIPALE (Chrome/Edge Android ≥ 108) : Navigation API ──────────────
    // navigate('traverse') se déclenche AVANT que le bouton retour n'agisse ; preventDefault()
    // ANNULE la traversée → l'app ne peut PAS être fermée, quel que soit l'état de l'historique.
    // C'est l'API officielle pour ce cas — contrairement aux sentinelles pushState, elle n'est
    // pas soumise à la History Manipulation Intervention (qui ne crédite qu'UNE entrée par
    // interaction et sautait nos rafales → journal Thomas : « mount » après chaque 2e retour).
    let onNavigate = null;
    if (typeof window !== 'undefined' && window.navigation) {
      onNavigate = (e) => {
        if (e.navigationType !== 'traverse') return;
        if (!e.cancelable) { logNav('traverse non-annulable'); return; } // popstate prendra le relais
        e.preventDefault();
        doBack('nav-intercept');
      };
      window.navigation.addEventListener('navigate', onNavigate);
    }

    // ── Voie de SECOURS (iOS Safari, navigateurs sans Navigation API) : popstate ──
    // Si la traversée n'a pas été annulée (pas d'API, ou non-annulable), on navigue dans
    // l'app et on réarme le tampon de sentinelles.
    const onPop = () => {
      armBuffer(4);
      doBack('popstate');
    };
    window.addEventListener('popstate', onPop);

    // ── DERNIER REMPART : confirmation avant fermeture ─────────────────────────────
    // Chrome consomme le « crédit d'interaction » à chaque retour annulé : en matraquant
    // le bouton retour SANS re-toucher l'écran, toutes les protections s'épuisent et Chrome
    // force la sortie (anti-piégeage volontairement infranchissable). Dans ce cas, si
    // l'utilisateur est DANS un projet/une visite, on demande confirmation au lieu de
    // fermer sec. À l'accueil : aucun dialogue (fermer depuis l'accueil = volontaire).
    const onBeforeUnload = (e) => {
      if (ouvertRef.current || selectedVisiteIdRef.current) {
        e.preventDefault();
        e.returnValue = '';
        return '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('beforeunload', onBeforeUnload);
      if (onNavigate) window.navigation.removeEventListener('navigate', onNavigate);
    };
  }, [armBuffer, logNav]);

  useEffect(() => {
    const onKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
        // Ne pas capturer Ctrl+Z quand l'utilisateur écrit dans un champ éditable
        // (observation, titre, input…) : laisser l'annulation NATIVE du texte agir.
        const el = document.activeElement;
        if (el && (el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return;
        e.preventDefault();
        if (canUndo()) {
          undo();
          setUndoToast('Modification annulée');
          clearTimeout(undoToastRef.current);
          undoToastRef.current = setTimeout(() => setUndoToast(null), 2500);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [undo]);

  // Après 6s sans réponse Supabase, afficher le cache local avec bandeau "sync en cours"
  useEffect(() => {
    if (remoteLoaded) return;
    const t = setTimeout(() => setSplashTimedOut(true), 6000);
    return () => clearTimeout(t);
  }, [remoteLoaded]);

  // Garder le splash jusqu'à avoir quelque chose à afficher :
  // - timeout déclenché ET cache local non vide → dashboard + bandeau jaune
  // - cache local vide → splash jusqu'au chargement Supabase (évite les tuiles vides)
  const hasDataToShow = hydrated && projets.length > 0;
  // HORS LIGNE : on n'attend JAMAIS le serveur (il ne répondra pas). Dès que le cache
  // local est lu (hydrated), on affiche l'app — même vide → jamais de spinner infini
  // (retour Thomas : « l'appli tourne sur l'icône sans s'ouvrir » hors connexion).
  const offlineReady = !isOnline && hydrated;
  const showSplash = !remoteLoaded && !offlineReady && (!splashTimedOut || !hasDataToShow);

  const dotColor = syncStatus === 'ok' ? DA.urgGrn : syncStatus === 'saving' ? DA.urgAmb : DA.red;
  const dotLabel = syncStatus === 'saving' ? 'Sauvegarde…' : syncStatus === 'error' ? 'Erreur sync' : 'Sauvegardé';

  // Archiver = vider aussi le cache hors-ligne local du projet (photos IndexedDB) pour ne pas
  // surcharger l'appareil. AUCUNE donnée serveur touchée : désarchiver re-télécharge si besoin.
  const handleArchive = (id) => { updateProjet(id, { statut: 'archive' }); setOuvert(null); purgeProjectOffline(id); };
  const handleUnarchive = (id) => {
    updateProjet(id, { statut: 'en_cours' });
    hydratePhotos(id);
    hydratePlanLibrary(id).then(lm => hydratePlans(id, lm));
  };

  if (showSplash) return (
    <div style={{ position:'fixed',inset:0,background:'white',display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',gap:32,zIndex:9999 }}>
      {logoUrl && <img src={logoUrl} alt="Assemblage Ingénierie" style={{ width:220,maxWidth:'60vw',objectFit:'contain' }}/>}
      <div style={{ display:'flex',flexDirection:'column',alignItems:'center',gap:10,color:DA.grayL }}>
        <Ic n="spn" s={28}/>
        <span style={{ fontSize:11,letterSpacing:1,textTransform:'uppercase',fontWeight:600 }}>Chargement…</span>
      </div>
    </div>
  );

  const isMobile = typeof window !== 'undefined' && window.innerWidth < 900;

  return (
    <div style={{ display:'flex',flexDirection:'column',height:'100dvh',width:'100%',fontFamily:"'Inter',system-ui,sans-serif",background:DA.grayXL }}>

      {/* Diagnostic retour (#navdebug) : 5 taps dans le coin haut-gauche, écoutés au niveau
          window (cf. onCornerTap) — plus de zone invisible qui masquait le bouton « ← Retour ». */}

      {/* Barre d'état iOS (notch/Dynamic Island) : en PWA black-translucent le contenu passe
          SOUS la barre système. Cet espaceur réserve la zone UNE SEULE FOIS pour toute l'app —
          headers ET bandeaux d'alerte (hors-ligne, erreur, restauration) démarrent en dessous.
          Les headers d'écran ne doivent plus porter leur propre env(safe-area-inset-top). */}
      <div style={{ height:'env(safe-area-inset-top, 0px)', flexShrink:0, background:(isMobile && ouvert) ? DA.black : DA.white }} />

      {/* Header — caché sur mobile quand dans un projet */}
      {!(isMobile && ouvert) && <div style={{ background:DA.white,borderBottom:`1px solid ${DA.border}`,padding:'8px 16px',display:'flex',alignItems:'center',justifyContent:'space-between',flexShrink:0 }}>
        <div style={{ display:'flex',alignItems:'center',cursor: ouvert ? 'pointer' : 'default' }} onClick={() => setOuvert(null)}>
          <img src={headerLogoUrl} alt="Assemblage Ingénierie" style={{ height:36,objectFit:'contain' }}/>
          <span onClick={e => e.stopPropagation()}>
            <PresenceBubbles projets={projets} currentProjectId={ouvert?.id ?? null}
              onOpenProject={(id) => { const p = projets.find(x => x.id === id); if (p) { setOuvert(p); setSelectedVisiteId(null); hydratePlanLibrary(p.id).then(lm => hydratePlans(p.id, lm)); } }}/>
          </span>
        </div>
        <div style={{ display:'flex',alignItems:'center',gap:8 }}>
          {/* 'offline' = silencieux : le bandeau hors-ligne global informe déjà */}
          {syncStatus !== 'ok' && syncStatus !== 'offline' && (
            <div style={{ display:'flex',alignItems:'center',gap:5,padding:'3px 8px',borderRadius:8,background:syncStatus==='error'?DA.redL:'#FEF3C7' }}>
              {syncStatus === 'saving' ? <Ic n="spn" s={10}/> : <div style={{ width:6,height:6,borderRadius:'50%',background:dotColor }}/>}
              <span style={{ color:syncStatus==='error'?DA.red:DA.urgAmb,fontSize:10,fontWeight:600 }}>{dotLabel}</span>
            </div>
          )}
          {/* Actualiser : icône visible UNIQUEMENT hors projet — dans un projet, le header
              noir (VisitesScreen/VueProjet) porte le sien → jamais deux boutons Actualiser. */}
          {!ouvert && (
            <button onClick={handleRefresh} disabled={refreshing} aria-label="Actualiser" title="Actualiser depuis le serveur"
              style={{ width:40,height:40,display:'flex',alignItems:'center',justifyContent:'center',background:'none',border:'none',color:DA.gray,cursor:refreshing?'default':'pointer',borderRadius:8 }}>
              {refreshing ? <Ic n="spn" s={18}/> : <Ic n="rld" s={18}/>}
            </button>
          )}
          <div style={{ position:'relative' }}>
            <button onClick={() => setHeaderMenuOpen(v => !v)} aria-label="Plus d'options" title="Plus d'options"
              style={{ width:40,height:40,display:'flex',alignItems:'center',justifyContent:'center',background:'none',border:'none',color:DA.gray,cursor:'pointer',borderRadius:8,position:'relative' }}>
              <Ic n="dts" s={19}/>
              {pendingCount > 0 && (
                <span style={{ position:'absolute',top:2,right:2,background:DA.red,color:'white',borderRadius:'50%',width:14,height:14,fontSize:9,fontWeight:800,display:'flex',alignItems:'center',justifyContent:'center',lineHeight:1 }}>{pendingCount}</span>
              )}
            </button>
            {headerMenuOpen && <div onClick={() => setHeaderMenuOpen(false)} style={{ position:'fixed',inset:0,zIndex:69 }}/>}
            {headerMenuOpen && (
              <div style={{ position:'absolute',top:'100%',right:0,marginTop:4,background:DA.white,borderRadius:10,boxShadow:'0 8px 28px rgba(0,0,0,0.18)',border:`1px solid ${DA.border}`,zIndex:70,minWidth:200,overflow:'hidden' }}>
                <button onClick={() => { setShowAccount(true); setHeaderMenuOpen(false); }}
                  style={{ width:'100%',display:'flex',alignItems:'center',gap:10,padding:'13px 16px',fontSize:13,color:DA.gray,background:'none',border:'none',cursor:'pointer',textAlign:'left' }}>
                  <Ic n="usr" s={16}/> Mon compte
                </button>
                <button onClick={() => { setShowSettings(true); setHeaderMenuOpen(false); }}
                  style={{ width:'100%',display:'flex',alignItems:'center',gap:10,padding:'13px 16px',fontSize:13,color:DA.gray,background:'none',border:'none',cursor:'pointer',textAlign:'left',borderTop:`1px solid ${DA.border}` }}>
                  <Ic n="sld" s={16}/> Paramètres
                </button>
                {/* Disponible aussi sur téléphone (demande Thomas) — le tableau défile
                    horizontalement sur petit écran. */}
                <button onClick={() => { setShowContacts(true); setHeaderMenuOpen(false); }}
                  style={{ width:'100%',display:'flex',alignItems:'center',gap:10,padding:'13px 16px',fontSize:13,color:DA.gray,background:'none',border:'none',cursor:'pointer',textAlign:'left',borderTop:`1px solid ${DA.border}` }}>
                  <Ic n="usr" s={16}/> Carnet d'intervenants
                </button>
                {profile?.role === 'admin' && (
                  <button onClick={() => { setShowAdmin(true); setPendingCount(0); setHeaderMenuOpen(false); }}
                    style={{ width:'100%',display:'flex',alignItems:'center',justifyContent:'space-between',gap:10,padding:'13px 16px',fontSize:13,color:DA.gray,background:'none',border:'none',cursor:'pointer',textAlign:'left',borderTop:`1px solid ${DA.border}` }}>
                    <span style={{ display:'flex',alignItems:'center',gap:10 }}><Ic n="usr" s={16}/> Administration</span>
                    {pendingCount > 0 && <span style={{ background:DA.red,color:'white',borderRadius:10,fontSize:11,fontWeight:800,padding:'1px 7px' }}>{pendingCount}</span>}
                  </button>
                )}
                {onLogout && (
                  <button onClick={() => { setHeaderMenuOpen(false); onLogout(); }}
                    style={{ width:'100%',display:'flex',alignItems:'center',gap:10,padding:'13px 16px',fontSize:13,color:DA.red,background:'none',border:'none',cursor:'pointer',textAlign:'left',borderTop:`1px solid ${DA.border}` }}>
                    <Ic n="x" s={16}/> Se déconnecter
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>}

      {/* Bandeau connexion lente — desktop ou hors projet */}
      {!remoteLoaded && splashTimedOut && hasDataToShow && !(isMobile && ouvert) && (
        <div style={{ background:'#78350F', padding:'6px 16px', display:'flex', alignItems:'center', gap:8, flexShrink:0 }}>
          <Ic n="spn" s={12}/>
          <span style={{ fontSize:11, color:'#FEF3C7', fontWeight:600 }}>Synchronisation en cours — données du cache affichées</span>
        </div>
      )}

      {/* Bandeau hors ligne — toujours visible, desktop + mobile */}
      {!isOnline && (
        <div style={{ background:'#1C1917', padding:'7px 16px', display:'flex', alignItems:'center', gap:8, flexShrink:0, zIndex:40 }}>
          <span style={{ fontSize:14 }}>📵</span>
          <span style={{ fontSize:12, color:'#FEF3C7', fontWeight:700, flex:1 }}>Hors ligne — modifications sauvegardées localement, synchronisation à la reconnexion</span>
        </div>
      )}


      {/* Bandeau erreur de chargement */}
      {loadError && projets.length === 0 && (
        <div style={{ background:'#7f1d1d', padding:'10px 16px', display:'flex', alignItems:'center', justifyContent:'space-between', gap:12, flexShrink:0 }}>
          <div style={{ display:'flex', alignItems:'center', gap:8 }}>
            <Ic n="x" s={14} color="#FCA5A5"/>
            <div>
              <span style={{ fontSize:12, color:'#FEF2F2', fontWeight:700 }}>Impossible de charger les projets</span>
              <span style={{ fontSize:10, color:'rgba(252,161,161,0.8)', marginLeft:8 }}>{loadError}</span>
            </div>
          </div>
          <button
            onClick={() => window.location.reload()}
            style={{ background:'rgba(255,255,255,0.15)', border:'1px solid rgba(255,255,255,0.3)', color:'#fff', fontSize:11, fontWeight:700, padding:'4px 10px', borderRadius:6, cursor:'pointer', flexShrink:0 }}
          >
            Réessayer
          </button>
        </div>
      )}

      {/* Bandeau restauration boîte noire — perte de données détectée au chargement.
          (Retour Thomas 06/11 : « à chaque fois j'ai peur que ça m'écrase des trucs ».) On montre
          d'abord CE QUI CHANGE, élément par élément ; seuls les éléments cochés sont AJOUTÉS
          (BackupDiffPanel / lib/backupDiff.js). Rien de concret à remettre → pas de bandeau. */}
      {backupRecovery && backupGroups.length > 0 && (
        <div style={{ background:'#7c2d12', padding:'10px 16px', display:'flex', alignItems:'center', justifyContent:'space-between', gap:12, flexShrink:0, flexWrap:'wrap' }}>
          <div style={{ display:'flex', alignItems:'center', gap:8, minWidth:0 }}>
            <Ic n="arc" s={16} color="#FED7AA"/>
            <div style={{ minWidth:0 }}>
              <span style={{ fontSize:12, color:'#FFEDD5', fontWeight:700 }}>
                La sauvegarde de cet appareil contient des éléments absents aujourd'hui
              </span>
              <span style={{ fontSize:10, color:'rgba(254,215,170,0.85)', marginLeft:8 }}>
                {new Date(backupRecovery.snapshot.ts).toLocaleString('fr-FR')} — {backupGroups.map(g => `${g.nom || 'projet'} (${g.entries.filter(e => !e.info).length})`).join(', ')}
              </span>
            </div>
          </div>
          <div style={{ display:'flex', gap:8, flexShrink:0 }}>
            <button
              onClick={() => setBackupDiffOpen(true)}
              style={{ background:'#EA580C', border:'1px solid #F97316', color:'#fff', fontSize:11, fontWeight:700, padding:'5px 12px', borderRadius:6, cursor:'pointer' }}
            >
              Voir ce qui change
            </button>
            <button
              onClick={dismissBackupRecovery}
              style={{ background:'rgba(255,255,255,0.12)', border:'1px solid rgba(255,255,255,0.25)', color:'#fff', fontSize:11, fontWeight:700, padding:'5px 12px', borderRadius:6, cursor:'pointer' }}
            >
              Ignorer
            </button>
          </div>
        </div>
      )}
      {backupDiffOpen && backupRecovery && (
        <BackupDiffPanel groups={backupGroups} savedAt={backupRecovery.snapshot.ts}
          onApply={restoreFromBackup} onClose={() => setBackupDiffOpen(false)}/>
      )}

      {/* Corps */}
      <div style={{ flex:1,overflow:'hidden' }}>
        {ouvert && selectedVisiteId ? (
          <VueProjet
            projet={projets.find(p => p.id === ouvert.id) ?? ouvert}
            visiteId={selectedVisiteId}
            onBack={() => setSelectedVisiteId(null)}
            onRefresh={handleRefresh}
            refreshing={refreshing}
            onUpdate={upd => updateProjet(ouvert.id, upd)}
            onDeletePlan={(id, visiteId) => deletePlanFromLibrary(ouvert.id, id, visiteId)}
            setBackHandler={setBackHandler}
            syncStatus={syncStatus}
            onRestoreZone={restoreZone}
            onRestoreObservation={restoreObservation}
            onRestoreLostAnnots={restoreLostAnnots}
            onRestoreZoneAnnotations={restoreZoneAnnotations}
            onRestoreItemText={restoreItemText}
            onRestoreStoragePhotos={restoreStoragePhotos}
            onRestoreDeletedPlans={(opts) => restoreDeletedPlans(ouvert.id, opts)}
            onUnhidePlans={(visiteId, ids) => unhidePlansInVisit(ouvert.id, visiteId, ids)}
            initialTab={openTab}
          />
        ) : ouvert ? (
          <VisitesScreen
            projet={projets.find(p => p.id === ouvert.id) ?? ouvert}
            onBack={() => { setOuvert(null); setSelectedVisiteId(null); }}
            onSelectVisite={setSelectedVisiteId}
            onHydrateVisite={vid => hydratePhotos(ouvert.id, vid)}
            onUpdateProjet={upd => updateProjet(ouvert.id, upd)}
            syncStatus={syncStatus}
            onRefresh={handleRefresh}
            refreshing={refreshing}
            dirty={dirtyProjectIds.has(ouvert.id)}
            stale={staleIds.has(ouvert.id)}
            visitMode={syncPaused}
            onToggleVisitMode={setVisitMode}
            pinnedVisites={pinnedVisites}
            onPinVisite={pinVisite}
            onUnpinVisite={unpinVisite}
          />
        ) : (
          <div style={{ height:'100%',overflowY:'auto',scrollbarGutter:'stable' }}>
            {/* scrollbar-gutter: réserve la place de la barre de défilement même quand le contenu
                est court → plus de décalage horizontal en changeant d'onglet (Mes projets ↔
                Assemblage) selon qu'il y a ou non une barre de défilement (retour Thomas). */}
            <Dashboard
              projets={projets}
              profile={profile}
              remoteLoaded={remoteLoaded}
              staleIds={staleIds}
              dirtyIds={dirtyProjectIds}
              syncStatus={syncStatus}
              onSelect={(p) => { setOuvert(p); setSelectedVisiteId(null); hydratePlanLibrary(p.id).then(lm => hydratePlans(p.id, lm)); }}
              onNew={() => setShowNew(true)}
              onUpd={updateProjet}
              onArchive={handleArchive}
              onUnarchive={handleUnarchive}
              onDelete={deleteProjet}
              onEdit={setEditTarget}
            />
          </div>
        )}
      </div>

      {showNew && <NewProjet onClose={() => setShowNew(false)} onSave={(f) => { addProjet(f); setShowNew(false); }}/>}
      {editTarget && <EditProjet projet={editTarget} onClose={() => setEditTarget(null)} onSave={(f) => { updateProjet(editTarget.id, f); setEditTarget(null); }}/>}
      {showAdmin && <AdminPanel currentUserId={profile?.id} onClose={() => setShowAdmin(false)} onPendingCountChange={setPendingCount}/>}
      {/* Première connexion depuis la MAJ : fiche incomplète (Prénom/Nom/Initiales) → le modal
          s'ouvre automatiquement en mode bloquant. Les initiales alimentent le filtre
          « Mes projets » et le pré-chargement hors-ligne. */}
      {(showAccount || isProfileIncomplete(profile)) && (
        <AccountModal profile={profile} session={session} forceComplete={isProfileIncomplete(profile)}
          onClose={() => setShowAccount(false)} onSaved={onProfileSaved}/>
      )}
      {showSettings && <SettingsModal onClose={() => setShowSettings(false)} projets={projets} profile={profile} onPrecacheProject={precacheProjectOffline} onRestoreObservation={restoreObservation} onRestoreZoneAnnotations={restoreZoneAnnotations} onRestoreZone={restoreZone}/>}
      {showContacts && <ContactsManagerModal projets={projets} onClose={() => setShowContacts(false)}/>}

      {undoToast && (
        <div style={{ position:'fixed',bottom:24,left:'50%',transform:'translateX(-50%)',background:'rgba(30,30,30,0.92)',color:'#fff',padding:'10px 20px',borderRadius:10,fontSize:13,fontWeight:600,boxShadow:'0 4px 20px rgba(0,0,0,0.3)',zIndex:9999,pointerEvents:'none',display:'flex',alignItems:'center',gap:8 }}>
          <Ic n="und" s={15}/>
          {undoToast}
        </div>
      )}

      {navDebugOn && (
        <div onClick={() => { try { localStorage.removeItem('_navlog'); } catch {} setNavDebug([]); }}
          style={{ position:'fixed', bottom:0, left:0, right:0, zIndex:99999, background:'rgba(0,0,0,0.92)', color:'#0f0', fontSize:10, fontFamily:'monospace', padding:'6px 8px', maxHeight:200, overflowY:'auto', lineHeight:1.5 }}>
          <div style={{ color:'#ff0', fontWeight:700 }}>
            navAPI={String('navigation' in window)} · dm={window.matchMedia('(display-mode: standalone)').matches ? 'standalone' : 'browser'} · H={history.length} (tap = vider)
          </div>
          {navDebug.map((l, i) => <div key={i} style={l.includes('RELOAD') ? { color:'#f55', fontWeight:700 } : undefined}>{l}</div>)}
        </div>
      )}
    </div>
  );
}
