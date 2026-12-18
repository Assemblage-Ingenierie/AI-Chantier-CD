import React, { useState, useEffect, useMemo, useCallback, useRef, useImperativeHandle } from 'react';
import { DA, isBrouillon } from '../../lib/constants.js';
import { Ic } from '../ui/Icons.jsx';
import RapportPreview from './RapportPreview.jsx';
import ParticipantsEditor from './ParticipantsEditor.jsx';
import Annotator from './Annotator.jsx';
import AnnexesModal from './AnnexesModal.jsx';
import { setPhotoAnnotPref, setPhotoPref } from '../../lib/photoPrefs.js';
import { logEvent } from '../../lib/logger.js';
import Costar from './Costar.jsx';
import ReviewRequestModal from './ReviewRequestModal.jsx';
import { isSynthMode, synthRows, synthFlag } from '../../lib/recapSynth.js';
import DriveSaveBar from './DriveSaveBar.jsx';
import { saveReportToDrive, reportFileName } from '../../lib/driveReport.js';
import { affaireCode } from '../../lib/reviewRequest.js';
import { getAffaireNum } from '../../lib/driveUpload.js';
import { zoneLabel } from '../../lib/zoneGroups.js';
import { platformOf } from '../../lib/deviceCamera.js';
import { prepareGalleryFiles, shareToGallery, downloadToGallery } from '../../lib/photosToGallery.js';

function ConclusionEditor({ value, align, onChange, onAlignChange }) {
  const taRef = useRef();

  const wrap = (before, after) => {
    const ta = taRef.current;
    if (!ta) return;
    const s = ta.selectionStart, e = ta.selectionEnd;
    const newVal = value.slice(0, s) + before + value.slice(s, e) + after + value.slice(e);
    onChange(newVal);
    requestAnimationFrame(() => {
      ta.selectionStart = s + before.length;
      ta.selectionEnd   = e + before.length;
      ta.focus();
    });
  };

  const FMT = [
    { lbl:'G', title:'Gras',     b:'**', a:'**', fw:800 },
    { lbl:'I', title:'Italique', b:'*',  a:'*',  fi:'italic' },
    { lbl:'S', title:'Souligné', b:'__', a:'__', td:'underline' },
  ];
  const ALIGNS = [
    { k:'left',    sym:'←', lbl:'Gauche' },
    { k:'center',  sym:'↔', lbl:'Centrer' },
    { k:'right',   sym:'→', lbl:'Droite' },
    { k:'justify', sym:'☰', lbl:'Justifier' },
  ];

  return (
    <div style={{ marginTop:8 }}>
      <div style={{ display:'flex', gap:3, marginBottom:5, alignItems:'center', flexWrap:'wrap' }}>
        {FMT.map(btn => (
          <button key={btn.lbl}
            onMouseDown={e => { e.preventDefault(); wrap(btn.b, btn.a); }}
            title={btn.title}
            style={{ width:28, height:28, borderRadius:5, border:`1px solid ${DA.border}`, background:'white', cursor:'pointer',
              fontSize:12, fontWeight:btn.fw??400, fontStyle:btn.fi??'normal', textDecoration:btn.td??'none',
              color:DA.black, display:'flex', alignItems:'center', justifyContent:'center', flexShrink:0 }}>
            {btn.lbl}
          </button>
        ))}
        <div style={{ width:1, height:20, background:DA.border, margin:'0 2px', flexShrink:0 }}/>
        {ALIGNS.map(a => (
          <button key={a.k}
            onClick={() => onAlignChange(a.k)}
            title={a.lbl}
            style={{ width:28, height:28, borderRadius:5, fontSize:14, cursor:'pointer', flexShrink:0,
              border:`1.5px solid ${align===a.k ? DA.red : DA.border}`,
              background: align===a.k ? DA.redL : 'white',
              color: align===a.k ? DA.red : DA.gray,
              display:'flex', alignItems:'center', justifyContent:'center' }}>
            {a.sym}
          </button>
        ))}
      </div>
      <textarea
        ref={taRef}
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder="Saisissez votre conclusion…"
        rows={5}
        style={{ width:'100%', fontSize:11, border:`1px solid ${DA.border}`, borderRadius:8, padding:'8px 10px',
          outline:'none', boxSizing:'border-box', fontFamily:'inherit', resize:'vertical', color:DA.black,
          lineHeight:1.5, textAlign:align, background:'white' }}
      />
      <p style={{ fontSize:9, color:DA.grayL, margin:'2px 0 0', fontStyle:'italic' }}>
        Sélectionne du texte → clique G/I/S pour le mettre en forme
      </p>
    </div>
  );
}

// exportRef (optionnel) : rendu HORS ÉCRAN pour l'export groupé en zip (VisitesScreen) → expose
// toPdfBlob() de l'aperçu ; Costar masqué. onUpdate est alors un no-op (lecture seule).
export default function RapportTab({ projet, onUpdate, exportRef = null, visiteId = null, headerSlots = null }) {
  const [cutMode, setCutMode] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false); // « Faire relire » (email)
  const previewRef = useRef();
  useImperativeHandle(exportRef, () => ({ toPdfBlob: () => previewRef.current?.toPdfBlob?.() ?? null }), []);
  const [panelOpen, setPanelOpen] = useState(() => window.innerWidth >= 640);
  const [editingPlan, setEditingPlan] = useState(null); // { locId, epIdx, bg, paths }
  const [editingPhoto, setEditingPhoto] = useState(null); // { locId, itemId, photo, bg, paths }
  const [annexesOpen, setAnnexesOpen] = useState(false);
  const annexes = projet.annexes || [];
  const [panelW, setPanelW] = useState(() => {
    const saved = parseInt(localStorage.getItem('chantierai_panel_w') || '0', 10);
    return saved >= 220 && saved <= 600 ? saved : 300;
  });
  const localisations = projet.localisations || [];

  // Costar (castor relecteur) : version PC uniquement (écran large).
  const [isPc, setIsPc] = useState(() => window.innerWidth >= 900);
  useEffect(() => {
    const onResize = () => setIsPc(window.innerWidth >= 900);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    const onResize = () => setPanelOpen(w => window.innerWidth >= 640 ? true : w);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const startDrag = (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = panelW;
    const onMove = (ev) => {
      const newW = Math.min(600, Math.max(220, startW + ev.clientX - startX));
      setPanelW(newW);
      localStorage.setItem('chantierai_panel_w', String(newW));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const onUpdateItem = (locId, itemId, updatedItem) => {
    onUpdate({
      localisations: localisations.map(l =>
        l.id !== locId ? l : {
          ...l,
          items: (l.items || []).map(i => i.id !== itemId ? i : { ...i, ...updatedItem }),
        }
      ),
    });
  };

  // 3 échelles indépendantes (texte / forme / symbole), COORDONNÉES avec l'annotateur :
  // mêmes clés localStorage → un réglage est partagé entre l'annotateur et le rapport.
  // Migration depuis l'ancienne échelle unique 'chantierai_annot_scale'.
  const _oldAnnot = (() => {
    const v = parseFloat(localStorage.getItem('chantierai_annot_scale') ?? '1');
    return (isNaN(v) || v > 1.5) ? 1 : Math.max(0.3, Math.min(5, v));
  })();
  const _read = (k, fb) => { const v = parseFloat(localStorage.getItem(k) ?? String(fb)); return isNaN(v) ? fb : Math.max(0.3, Math.min(5, v)); };
  const [scaleText,   setScaleText]   = useState(() => _read('chantierai_scale_text', _oldAnnot));
  const [scaleSymbol, setScaleSymbol] = useState(() => _read('chantierai_scale_symbol', _oldAnnot));
  const [scaleShape,  setScaleShape]  = useState(() => _read('chantierai_scale_shape', 1));
  const annotScales = useMemo(() => ({ text: scaleText, shape: scaleShape, symbol: scaleSymbol }), [scaleText, scaleShape, scaleSymbol]);
  const setScale = (kind, v) => {
    if (kind === 'text')   { setScaleText(v);   localStorage.setItem('chantierai_scale_text', String(v)); }
    if (kind === 'shape')  { setScaleShape(v);  localStorage.setItem('chantierai_scale_shape', String(v)); }
    if (kind === 'symbol') { setScaleSymbol(v); localStorage.setItem('chantierai_scale_symbol', String(v)); }
    try { window.dispatchEvent(new Event('chantierai:annotscale')); } catch { /* ignore */ }
  };

  // Échelles SÉPARÉES pour les annotations des PHOTOS (indépendantes des plans). Défaut 1× (le
  // curseur est un AJUSTEMENT par-dessus l'agrandissement de base appliqué dans le rendu du
  // rapport — cf. REPORT_ANNOT_BOOST dans RapportPreview). On NE force PAS un défaut > 1 ici : ça
  // n'aurait aucun effet pour les utilisateurs qui ont déjà la clé localStorage.
  const [scaleTextPhoto,   setScaleTextPhoto]   = useState(() => _read('chantierai_scale_photo_text', 1));
  const [scaleSymbolPhoto, setScaleSymbolPhoto] = useState(() => _read('chantierai_scale_photo_symbol', 1));
  const [scaleShapePhoto,  setScaleShapePhoto]  = useState(() => _read('chantierai_scale_photo_shape', 1));
  const photoAnnotScales = useMemo(() => ({ text: scaleTextPhoto, shape: scaleShapePhoto, symbol: scaleSymbolPhoto }), [scaleTextPhoto, scaleShapePhoto, scaleSymbolPhoto]);
  const setScalePhoto = (kind, v) => {
    if (kind === 'text')   { setScaleTextPhoto(v);   localStorage.setItem('chantierai_scale_photo_text', String(v)); }
    if (kind === 'shape')  { setScaleShapePhoto(v);  localStorage.setItem('chantierai_scale_photo_shape', String(v)); }
    if (kind === 'symbol') { setScaleSymbolPhoto(v); localStorage.setItem('chantierai_scale_photo_symbol', String(v)); }
    try { window.dispatchEvent(new Event('chantierai:annotscale')); } catch { /* ignore */ }
  };

  const pageBreaks = projet.rapportPageBreaks || [];

  // Nettoie le commentaire : supprime HTML, markdown, puis tronque
  const shortSolution = (comment) => {
    if (!comment) return '';
    const clean = comment
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]+>/g, '')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/\*{1,3}([^*]+)\*{1,3}/g, '$1')
      .replace(/_{1,2}([^_]+)_{1,2}/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\n+/g, ' ')
      .trim();
    if (clean.length <= 70) return clean;
    const cut = clean.lastIndexOf(' ', 70);
    return clean.slice(0, cut > 20 ? cut : 70) + '…';
  };

  const recapRows = useMemo(() => {
    if (projet.includeTableauRecap === false) return [];
    // Synthèse IA (tableau v2) : points distincts issus de tout le rapport (cf. lib/recapSynth.js).
    if (isSynthMode(projet.tableauRecap)) return synthRows(projet.tableauRecap);
    const urgOrder = { haute: 0, moyenne: 1, basse: 2 };
    const ovMap = new Map((projet.tableauRecap || []).map(r => [r.itemId, r]));
    // Une observation alimente le récap si elle a du contenu (intitulé OU commentaire OU photos)
    // — pas seulement un intitulé. Sinon, en retirant les intitulés, les observations
    // disparaissaient du tableau récapitulatif.
    const hasContent = (i) => !!(
      (i.titre && i.titre.trim()) ||
      (i.commentaire && i.commentaire.replace(/<[^>]+>/g, '').trim()) ||
      (i.photos || []).some(p => p.data)
    );
    // Lignes issues des items (hors "fait" et hors "excluded")
    const itemRows = localisations.flatMap(loc =>
      (loc.items || []).filter(i => !isBrouillon(i) && hasContent(i) && i.suivi !== 'fait').map(i => {
        const ov = ovMap.get(i.id) || {};
        if (ov.excluded) return null;
        return {
          itemId: i.id,
          isCustom: false,
          locNom:   'zone'     in ov ? ov.zone     : zoneLabel(localisations, loc),
          titre:    'titre'    in ov ? ov.titre    : (i.titre      || ''),
          urgence:  'urgence'  in ov ? ov.urgence  : (i.urgence   || 'basse'),
          solution: 'solution' in ov ? ov.solution : '',
          commentaire: i.commentaire || '',
        };
      }).filter(Boolean)
    ).sort((a, b) => (urgOrder[a.urgence] ?? 2) - (urgOrder[b.urgence] ?? 2));
    // Lignes personnalisées ajoutées manuellement
    const customRows = (projet.tableauRecap || [])
      .filter(r => r.isCustom)
      .map(r => ({ itemId: r.itemId, isCustom: true, locNom: r.zone || '', titre: r.titre || '', urgence: r.urgence || 'basse', solution: r.solution || '', commentaire: '' }));
    return [...itemRows, ...customRows];
  }, [localisations, projet.includeTableauRecap, projet.tableauRecap]);

  // Accepte (itemId, field, value) OU (itemId, { field1: v1, field2: v2 }) pour mettre à jour
  // plusieurs champs en un seul appel — évite le bug de closure obsolète quand genRow écrit
  // titre ET solution coup sur coup (le 2e appel écrasait le 1er sur le même tableauRecap figé).
  // itemId peut aussi être un LOT [[itemId, patch], …] (génération IA par lots du tableau récap) :
  // tout est appliqué en UNE mise à jour — sinon chaque appel repartirait du même état et
  // écraserait le précédent.
  // Lu dans une ref (toujours la DERNIÈRE version) : un appel venant d'une closure plus ancienne
  // (génération IA par lots, 2e lot) ne repart plus d'un tableau périmé.
  const recapRef = useRef(projet.tableauRecap);
  recapRef.current = projet.tableauRecap;
  const updateRecapField = useCallback((itemId, field, value) => {
    const entries = Array.isArray(itemId)
      ? itemId
      : [[itemId, (typeof field === 'object' && field !== null) ? field : { [field]: value }]];
    const next = [...(recapRef.current || [])];
    for (const [id, patch] of entries) {
      const i = next.findIndex(r => r.itemId === id);
      // Ligne de synthèse retouchée à la main : gardée telle quelle à la prochaine régénération.
      if (i >= 0) next[i] = { ...next[i], ...patch, ...(next[i].synth ? { edited: true } : {}) };
      else next.push({ itemId: id, ...patch });
    }
    recapRef.current = next; // appels successifs avant le prochain rendu : ils s'enchaînent
    onUpdate({ tableauRecap: next });
  }, [onUpdate]);

  const deleteRecapRow = useCallback((itemId, isCustom) => {
    const curr = projet.tableauRecap || [];
    const synthRow = curr.find(r => r.itemId === itemId && r.synth);
    if (synthRow) {
      // Point de synthèse supprimé : mémorisé pour que l'IA ne le repropose pas.
      const flag = synthFlag(curr);
      onUpdate({ tableauRecap: curr.filter(r => r.itemId !== itemId).map(r => (r === flag ? { ...r, ignored: [...(r.ignored || []), synthRow.titre].filter(Boolean).slice(-40) } : r)) });
      return;
    }
    if (isCustom) {
      onUpdate({ tableauRecap: curr.filter(r => r.itemId !== itemId) });
    } else {
      // Marque comme excluded (pas physiquement supprimé pour permettre le retour)
      const has = curr.some(r => r.itemId === itemId);
      onUpdate({ tableauRecap: has
        ? curr.map(r => r.itemId === itemId ? { ...r, excluded: true } : r)
        : [...curr, { itemId, excluded: true }]
      });
    }
  }, [projet.tableauRecap, onUpdate]);

  const addCustomRow = useCallback(() => {
    const id = 'custom_' + crypto.randomUUID();
    const curr = projet.tableauRecap || [];
    onUpdate({ tableauRecap: [...curr, { itemId: id, isCustom: true, zone: '', titre: '', urgence: 'basse', solution: '' }] });
  }, [projet.tableauRecap, onUpdate]);
  const togglePageBreak = (id) => {
    const curr = projet.rapportPageBreaks || [];
    if (curr.includes(id)) {
      onUpdate({ rapportPageBreaks: curr.filter(x => x !== id) });
      return;
    }
    // _pmsN = bloc dérivé d'une coupure de texte — résoudre vers le vrai break _pN stocké
    const pmsMatch = id.match(/^(.+)_pms(\d+)$/);
    if (pmsMatch) {
      const base = pmsMatch[1];
      const n = parseInt(pmsMatch[2]);
      const pBreaks = curr
        .filter(x => { const m = x.match(/^(.+)_p(\d+)$/); return m && m[1] === base; })
        .sort((a, b) => parseInt(a.match(/_p(\d+)$/)[1]) - parseInt(b.match(/_p(\d+)$/)[1]));
      const target = pBreaks[n - 1];
      if (target) { onUpdate({ rapportPageBreaks: curr.filter(x => x !== target) }); return; }
    }
    // Nouveau saut forcé sur un bloc : on oublie un éventuel « saut automatique supprimé » au même
    // endroit (les deux se contrediraient).
    onUpdate({ rapportPageBreaks: [...curr.filter(x => x !== `nb:${id}:`), id] });
  };

  // PDF identique à l'aperçu (même moteur que l'export groupé, budget ~5 Mo) → Drive de l'affaire.
  const uploadReport = async (dest, onProgress) => {
    const blob = await previewRef.current?.toPdfBlob?.();
    if (!blob) throw new Error('PDF impossible à préparer');
    const fileName = reportFileName({ dateVisite: projet.dateVisite, code: affaireCode(projet.nom), visiteLabel: projet.visiteNom });
    const r = await saveReportToDrive({ blob, projetNom: projet.nom, projetNum: getAffaireNum(projet.id), dest, fileName, onProgress });
    logEvent('rapport.drive', { dest, size: blob.size, replaced: !!r.replaced, auto: !onProgress });
    return r;
  };

  // Bouton « PDF » : impression comme avant, PUIS copie automatique dans le dossier DET de
  // l'affaire sur le Drive (demande Thomas 18/12). En arrière-plan, jamais bloquant : un échec
  // (hors ligne, affaire introuvable) n'empêche pas l'export, il est juste signalé.
  const [autoDrive, setAutoDrive] = useState(null); // { state:'busy'|'done'|'err', ... }
  const autoDriveBusy = useRef(false);
  const autoDriveHide = useRef(null);
  useEffect(() => () => clearTimeout(autoDriveHide.current), []);
  const handleExport = async () => {
    await previewRef.current?.print();
    if (!projet?.id || autoDriveBusy.current) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    autoDriveBusy.current = true;
    clearTimeout(autoDriveHide.current);
    // Petit délai : on laisse d'abord la fenêtre d'impression s'ouvrir (l'encodage du PDF est lourd).
    await new Promise(r => setTimeout(r, 1500));
    setAutoDrive({ state: 'busy' });
    try {
      const r = await uploadReport('det');
      setAutoDrive({ state: 'done', ...r });
      autoDriveHide.current = setTimeout(() => setAutoDrive(null), 8000);
    } catch (e) {
      setAutoDrive({ state: 'err', msg: e?.message || 'Envoi impossible' });
      autoDriveHide.current = setTimeout(() => setAutoDrive(null), 12000);
    } finally {
      autoDriveBusy.current = false;
    }
  };

  const [zipping, setZipping] = useState(false);

  const collectPhotos = () => localisations.flatMap(loc =>
      (loc.items || []).filter(item => !isBrouillon(item)).flatMap(item =>
        (item.photos || []).filter(ph => ph.data).map((ph, idx) => ({
          data: ph.data,
          name: ph.name || `photo_${idx + 1}.webp`,
          locNom: loc.nom || 'Sans zone',
          itemTitre: item.titre || 'Sans titre',
        }))
      )
    );

  // ── « Photos (N) » sur TÉLÉPHONE : choix galerie / ZIP (demande Thomas 03/12). PC : ZIP direct.
  // null = fermé ; { step: 'choose' | 'preparing' | 'ready' | 'done', n, total, files, msg }
  const [gallerySheet, setGallerySheet] = useState(null);
  const handlePhotosClick = () => {
    const { isIOS, isAndroid } = platformOf();
    if (isIOS || isAndroid) setGallerySheet({ step: 'choose' });
    else handleExportPhotos();
  };
  const startGallery = async () => {
    const { isIOS } = platformOf();
    const photos = collectPhotos();
    setGallerySheet({ step: 'preparing', n: 0, total: photos.length });
    const files = await prepareGalleryFiles(photos, projet.nom, (n, total) => setGallerySheet(s => (s ? { ...s, n, total } : s)));
    logEvent('export.galleryPhotos', { photos: photos.length, ok: files.length, ios: isIOS });
    if (!files.length) { setGallerySheet({ step: 'done', msg: 'Aucune photo n\'a pu être récupérée (réseau ?). Réessayez.' }); return; }
    if (isIOS) { setGallerySheet({ step: 'ready', files }); return; } // la feuille de partage exige un nouvel appui
    await downloadToGallery(files);
    setGallerySheet({ step: 'done', msg: `${files.length} photo${files.length > 1 ? 's' : ''} enregistrée${files.length > 1 ? 's' : ''} dans le téléphone (Galerie › Téléchargements).` });
  };
  const shareReady = async () => {
    const files = gallerySheet?.files || [];
    const r = await shareToGallery(files);
    if (r === 'ok') setGallerySheet({ step: 'done', msg: 'Si vous avez choisi « Enregistrer les images », les photos sont dans l\'app Photos.' });
    else if (r === 'cancel') setGallerySheet(s => s);
    else { await downloadToGallery(files); setGallerySheet({ step: 'done', msg: `${files.length} photo(s) téléchargée(s).` }); }
  };

  const handleExportPhotos = async () => {
    const allPhotos = collectPhotos();
    if (allPhotos.length === 0) { alert('Aucune photo disponible.'); return; }

    // Avertissement de volume (audit point 2) : chaque photo distante est re-téléchargée depuis
    // Supabase Storage → egress. Au-delà d'un seuil, on informe avant de lancer un gros transfert.
    const remoteCount = allPhotos.filter(ph => !ph.data.startsWith('data:')).length;
    if (remoteCount > 40) {
      const estMo = Math.round(remoteCount * 0.3); // ~0,3 Mo/photo compressée, ordre de grandeur
      if (!window.confirm(`Ce téléchargement va récupérer ${remoteCount} photos depuis le serveur (~${estMo} Mo). Continuer ?`)) return;
    }

    setZipping(true);
    let zippedBytes = 0;
    try {
      const { default: JSZip } = await import('jszip'); // chargé à la demande (code splitting)
      const zip = new JSZip();
      const sanitize = s => s.replace(/[^a-zA-Z0-9À-ÿ _-]/g, '_').trim().slice(0, 60);
      const counts = {};
      for (const ph of allPhotos) {
        const folder = sanitize(ph.locNom);
        const base   = sanitize(ph.itemTitre);
        const key    = `${folder}/${base}`;
        counts[key]  = (counts[key] || 0) + 1;
        const ext    = ph.name.includes('.') ? ph.name.split('.').pop() : 'jpg';
        const fname  = `${base}_${counts[key]}.${ext}`;
        try {
          if (ph.data.startsWith('data:')) {
            const b64 = ph.data.includes(',') ? ph.data.split(',')[1] : ph.data;
            zip.folder(folder).file(fname, b64, { base64: true });
          } else {
            const resp = await fetch(ph.data);
            if (!resp.ok) continue;
            const blob = await resp.blob();
            zippedBytes += blob.size || 0;
            zip.folder(folder).file(fname, blob);
          }
        } catch { /* skip photo en erreur */ }
      }
      // Suivi du volume d'egress consommé par l'export ZIP (anticipation des pics — audit point 2).
      logEvent('export.zipPhotos', { photos: allPhotos.length, remote: remoteCount, downloadedBytes: zippedBytes });
      const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 3 } });
      const datePart = projet.dateVisite ? projet.dateVisite.replace(/-/g, '_') : null;
      const nomVisite = projet.visiteNom ? sanitize(projet.visiteNom) : null;
      const ingPart = projet.ingenieur ? `_(${projet.ingenieur})` : '';
      const parts = [datePart, nomVisite].filter(Boolean);
      const zipName = parts.length > 0 ? `${parts.join('_')}${ingPart}` : sanitize(projet.nom || 'rapport');
      const fileName = `${zipName}_photos.zip`;
      // iOS Safari IGNORE l'attribut `download` (téléchargement muet) → on passe par la feuille
      // de partage native quand elle accepte les fichiers. Ailleurs : lien de téléchargement classique.
      const linkDownload = () => {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = fileName; a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      };
      const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) && !window.MSStream;
      const file = new File([blob], fileName, { type: 'application/zip' });
      if (isIOS && navigator.canShare?.({ files: [file] })) {
        try { await navigator.share({ files: [file], title: fileName }); }
        catch (err) { if (err?.name !== 'AbortError') linkDownload(); } // annulation utilisateur = ne rien faire
      } else {
        linkDownload();
      }
    } catch (e) {
      console.error('ZIP photos:', e);
      alert('Erreur lors de la création du ZIP : ' + (e.message || e));
    }
    setZipping(false);
  };

  const totalPhotos = useMemo(() =>
    localisations.flatMap(l => l.items || []).filter(i => !isBrouillon(i)).reduce((s, i) => s + (i.photos || []).filter(p => p.data).length, 0),
  [localisations]);


  const isMobile = typeof window !== 'undefined' && window.innerWidth < 640;
  const showPanel = panelOpen || !!headerSlots;
  // Zoom de l'aperçu (PC), mémorisé sur l'appareil.
  const [reportZoom, setReportZoom] = useState(() => { try { const v = parseFloat(localStorage.getItem('chantierai_report_zoom')); return v >= 0.5 && v <= 2.5 ? v : 1; } catch { return 1; } });
  const setZoom = (v) => { const z = Math.min(2.5, Math.max(0.5, v)); setReportZoom(z); try { localStorage.setItem('chantierai_report_zoom', String(z)); } catch { /* ignore */ } };

  // Enregistrement du PDF sur le Drive (en haut du panneau Paramètres).
  const driveBar = projet?.id ? <DriveSaveBar compact onSave={uploadReport}/> : null;

  return (
    <div style={{ display:'flex', height:'100%', overflow:'hidden', position:'relative' }}>

      {/* ── Panneau gauche : paramètres ── (PC, barre unique : toujours ouvert, plus de bouton
          « Paramètres » — retour Thomas 27/11) */}
      {showPanel && (
      <div style={{ width: isMobile ? '100%' : panelW, display:'flex', flexDirection:'column', flexShrink:0, background:DA.white, position: isMobile ? 'absolute' : 'relative', inset: isMobile ? 0 : 'auto', zIndex: isMobile ? 10 : 'auto' }}>

        {/* Bouton retour — visible uniquement sur mobile */}
        {isMobile && (
          <div style={{ padding:'8px 12px', borderBottom:`1px solid ${DA.border}`, flexShrink:0, background:'#f8f8f8' }}>
            <button
              onClick={() => setPanelOpen(false)}
              style={{ display:'flex', alignItems:'center', gap:7, padding:'8px 14px', borderRadius:8, border:`1px solid ${DA.border}`, background:'white', cursor:'pointer', fontSize:13, fontWeight:700, color:DA.black, width:'100%' }}>
              <span style={{ fontSize:16, lineHeight:1, marginTop:-1 }}>‹</span>
              Retour à l'aperçu
            </button>
          </div>
        )}

        <div style={{ flex:1, overflowY:'auto', padding:12, display:'flex', flexDirection:'column', gap:10 }}>

          {/* ZOOM de l'aperçu (PC, demande Thomas 30/11 — Ctrl + molette sur l'aperçu marche aussi). */}
          {!isMobile && (
            <div style={{ display:'flex', alignItems:'center', gap:8, padding:'2px 2px 0' }}>
              <span style={{ fontSize:11, fontWeight:700, color:DA.gray, textTransform:'uppercase', letterSpacing:0.5 }}>Zoom</span>
              <button onClick={() => setZoom(Math.max(0.5, Math.round((reportZoom - 0.25) * 100) / 100))} title="Dézoomer"
                style={{ width:24, height:24, borderRadius:6, border:`1px solid ${DA.border}`, background:'white', cursor:'pointer', fontWeight:800, color:DA.gray, lineHeight:1 }}>−</button>
              <input type="range" min="0.5" max="2.5" step="0.05" value={reportZoom} onChange={e => setZoom(parseFloat(e.target.value))}
                style={{ flex:1, accentColor:DA.red, cursor:'pointer' }}/>
              <button onClick={() => setZoom(Math.min(2.5, Math.round((reportZoom + 0.25) * 100) / 100))} title="Zoomer"
                style={{ width:24, height:24, borderRadius:6, border:`1px solid ${DA.border}`, background:'white', cursor:'pointer', fontWeight:800, color:DA.gray, lineHeight:1 }}>+</button>
              <button onClick={() => setZoom(1)} title="Revenir à 100 %"
                style={{ minWidth:44, padding:'3px 6px', borderRadius:6, border:'none', background: reportZoom === 1 ? DA.grayXL : DA.redL, color: reportZoom === 1 ? DA.gray : DA.red, fontSize:11, fontWeight:800, cursor:'pointer' }}>
                {Math.round(reportZoom * 100)} %
              </button>
            </div>
          )}

          {/* PDF sur le Drive — tout en haut du panneau (demande Thomas 24/11). */}
          {driveBar}

          {/* Intervenants */}
          <ParticipantsEditor
            participants={projet.participants || []}
            onChange={ps => onUpdate({ participants: ps })}
          />

          {/* Maître d'ouvrage et date de visite : retirés d'ici (retour Thomas 24/11), ils se
              modifient sur la fiche de l'affaire et la tuile de la visite. */}

          {/* Photos par ligne */}
          <div>
            <label style={{ fontSize:10, fontWeight:700, color:DA.gray, display:'block', marginBottom:6, textTransform:'uppercase', letterSpacing:0.5 }}>
              Photos par ligne (PDF)
            </label>
            <div style={{ display:'flex', gap:6 }}>
              {[1, 2, 3].map(n => (
                <button key={n} onClick={() => onUpdate({ photosParLigne: n })}
                  style={{ flex:1, padding:'7px 0', borderRadius:8, fontSize:12, fontWeight:700,
                    border:`2px solid ${(projet.photosParLigne ?? 2) === n ? DA.red : DA.border}`,
                    background:(projet.photosParLigne ?? 2) === n ? DA.redL : DA.white,
                    color:(projet.photosParLigne ?? 2) === n ? DA.red : DA.gray,
                    cursor:'pointer' }}>
                  {n}
                </button>
              ))}
            </div>
          </div>

          {/* Taille des annotations — PLANS — 3 échelles indépendantes (coordonnées avec l'annotateur) */}
          <div>
            <label style={{ fontSize:10, fontWeight:700, color:DA.gray, display:'block', marginBottom:6, textTransform:'uppercase', letterSpacing:0.5 }}>
              Taille des annotations · Plans
            </label>
            {[
              { kind:'text',   lbl:'Texte',    val:scaleText },
              { kind:'shape',  lbl:'Formes',   val:scaleShape },
              { kind:'symbol', lbl:'Symboles', val:scaleSymbol },
            ].map(s => (
              <div key={s.kind} style={{ display:'flex', alignItems:'center', gap:8, marginBottom:5 }}>
                <span style={{ fontSize:10, fontWeight:600, color:DA.gray, minWidth:58 }}>{s.lbl}</span>
                <input type="range" min="0.3" max="3" step="0.1" value={s.val}
                  onChange={e => setScale(s.kind, parseFloat(e.target.value))}
                  style={{ flex:1, accentColor:DA.red, cursor:'pointer' }}/>
                <span style={{ fontSize:11, fontWeight:700, color:DA.black, minWidth:30, textAlign:'right' }}>{s.val.toFixed(1)}×</span>
              </div>
            ))}
            <p style={{ fontSize:9.5, color:DA.grayL, margin:'3px 0 0', fontStyle:'italic' }}>
              Affecte les marqueurs des plans. Réglages partagés avec l'annotateur.
            </p>
          </div>

          {/* Taille des annotations — PHOTOS — échelles distinctes des plans */}
          <div>
            <label style={{ fontSize:10, fontWeight:700, color:DA.gray, display:'block', marginBottom:6, textTransform:'uppercase', letterSpacing:0.5 }}>
              Taille des annotations · Photos
            </label>
            {[
              { kind:'text',   lbl:'Texte',    val:scaleTextPhoto },
              { kind:'shape',  lbl:'Formes',   val:scaleShapePhoto },
              { kind:'symbol', lbl:'Symboles', val:scaleSymbolPhoto },
            ].map(s => (
              <div key={s.kind} style={{ display:'flex', alignItems:'center', gap:8, marginBottom:5 }}>
                <span style={{ fontSize:10, fontWeight:600, color:DA.gray, minWidth:58 }}>{s.lbl}</span>
                <input type="range" min="0.3" max="3" step="0.1" value={s.val}
                  onChange={e => setScalePhoto(s.kind, parseFloat(e.target.value))}
                  style={{ flex:1, accentColor:DA.red, cursor:'pointer' }}/>
                <span style={{ fontSize:11, fontWeight:700, color:DA.black, minWidth:30, textAlign:'right' }}>{s.val.toFixed(1)}×</span>
              </div>
            ))}
            <p style={{ fontSize:9.5, color:DA.grayL, margin:'3px 0 0', fontStyle:'italic' }}>
              Affecte les annotations dessinées sur les photos (texte, flèches, symboles).
            </p>
          </div>

          {/* Plans en fin de rapport */}
          <div>
            <label style={{ display:'flex', alignItems:'center', gap:8, cursor:'pointer' }}>
              <input
                type="checkbox"
                checked={projet.plansEnFin ?? false}
                onChange={e => onUpdate({ plansEnFin: e.target.checked })}
                style={{ cursor:'pointer', width:14, height:14, accentColor:DA.red }}
              />
              <span style={{ fontSize:12, fontWeight:600, color:DA.black }}>Plans en fin de rapport</span>
            </label>
          </div>


          {/* Sauts de page : bouton déplacé dans la barre de l'aperçu, bien visible (demande Thomas 24/11). */}

          {/* Tableau récapitulatif */}
          <div>
            <label style={{ display:'flex', alignItems:'center', gap:8, cursor:'pointer' }}>
              <input
                type="checkbox"
                checked={projet.includeTableauRecap !== false}
                onChange={e => onUpdate({ includeTableauRecap: e.target.checked })}
                style={{ cursor:'pointer', width:14, height:14, accentColor:DA.red }}
              />
              <span style={{ fontSize:12, fontWeight:600, color:DA.black }}>Tableau récapitulatif</span>
            </label>
            {projet.includeTableauRecap !== false && (
              <p style={{ fontSize:10, color:DA.grayL, margin:'3px 0 0 22px', fontStyle:'italic' }}>
                Modifiable directement dans l'aperçu →
              </p>
            )}
          </div>

          {/* Option « Ajouter une conclusion » retirée (23/11, demande Thomas) : la conclusion
              s'écrit comme une observation. Les anciennes sont converties (lib/conclusionToObs.js). */}

          {/* Annexes PDF — jointes en fin de rapport (page « Annexes » + PDF à la suite) */}
          <div>
            <label style={{ fontSize:10, fontWeight:700, color:DA.gray, display:'block', marginBottom:6, textTransform:'uppercase', letterSpacing:0.5 }}>
              Annexes
            </label>
            <button
              onClick={() => setAnnexesOpen(true)}
              style={{ width:'100%', display:'flex', alignItems:'center', gap:9, padding:'10px 12px', borderRadius:10,
                border:`1px solid ${annexes.length ? DA.red : DA.border}`, background: annexes.length ? DA.redL : 'white', cursor:'pointer', textAlign:'left' }}>
              <Ic n="fil" s={16} color={annexes.length ? DA.red : DA.gray}/>
              <span style={{ flex:1, minWidth:0 }}>
                <span style={{ display:'block', fontSize:12.5, fontWeight:700, color: annexes.length ? DA.red : DA.black }}>
                  {annexes.length ? `${annexes.length} annexe${annexes.length > 1 ? 's' : ''}` : 'Ajouter des annexes'}
                </span>
                <span style={{ display:'block', fontSize:10.5, color:DA.grayL, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>
                  {annexes.length ? annexes.map(a => a.name).join(', ') : 'PDF joints à la fin (glisser-déposer ou Drive)'}
                </span>
              </span>
              <span style={{ flexShrink:0, color:DA.grayL, fontSize:16 }}>+</span>
            </button>
          </div>
        </div>

        {/* SAUT DE PAGE en bas du panneau, FIXE (ne défile pas avec le reste) — PC, barre unique
            (retour Thomas 27/11 : « en bas du panneau, mais non scrollable »). */}
        {headerSlots && (
          <div style={{ flexShrink:0, padding:'10px 12px', borderTop:`1px solid ${DA.border}`, background:DA.white }}>
            <button onClick={() => setCutMode(v => !v)} data-print="hide"
              title={cutMode ? 'Terminer (Échap)' : 'Forcer un saut de page : clique ensuite sur les ciseaux entre deux blocs'}
              style={{ width:'100%', display:'flex', alignItems:'center', justifyContent:'center', gap:8, padding:'11px 12px', borderRadius:10, cursor:'pointer',
                border: cutMode ? 'none' : `1.5px solid ${DA.red}`, background: cutMode ? DA.red : 'white', color: cutMode ? 'white' : DA.red, fontSize:13, fontWeight:800 }}>
              <span style={{ fontSize:15, lineHeight:1 }}>✂</span>
              {cutMode ? 'Terminer les sauts de page' : 'Saut de page'}
            </button>
          </div>
        )}

      </div>
      )}

      {/* ── Poignée de redimensionnement ── */}
      {showPanel && !isMobile && (
        <div
          onMouseDown={startDrag}
          style={{ width:5, flexShrink:0, cursor:'col-resize', background:'transparent', borderRight:`1px solid ${DA.border}`, position:'relative', zIndex:5 }}
          title="Glisser pour redimensionner"
        >
          <div style={{ position:'absolute', top:'50%', left:'50%', transform:'translate(-50%,-50%)', width:3, height:32, borderRadius:2, background:DA.border }}/>
        </div>
      )}

      {/* ── Panneau droit : aperçu A4 ── */}
      <RapportPreview
        ref={previewRef}
        headerSlots={exportRef ? null : headerSlots}
        userZoom={exportRef ? 1 : reportZoom}
        onUserZoom={exportRef || isMobile ? null : setZoom}
        projet={projet}
        localisations={localisations}
        photosParLigne={projet.photosParLigne ?? 2}
        pageBreaks={pageBreaks}
        onTogglePageBreak={togglePageBreak}
        plansEnFin={projet.plansEnFin ?? false}
        includeTableauRecap={projet.includeTableauRecap !== false}
        tableauRecap={projet.tableauRecap || []}
        annotScales={annotScales}
        photoAnnotScales={photoAnnotScales}
        includeConclusion={projet.includeConclusion ?? false}
        conclusion={projet.conclusion ?? ''}
        conclusionAlign={projet.conclusionAlign ?? 'left'}
        planPagesPaysage={projet.planPagesPaysage ?? false}
        planPages={projet.planPages ?? null}
        onSetPlanPages={(m) => onUpdate({ planPages: m })}
        annexes={annexes}
        onUpdateItem={onUpdateItem}
        onTogglePanel={() => setPanelOpen(v => !v)}
        panelOpen={showPanel}
        panelW={isMobile ? 0 : panelW}
        cutMode={cutMode}
        onCutModeChange={setCutMode}
        onExportPdf={handleExport}
        onExportPhotos={handlePhotosClick}
        onAskReview={projet?.id && isPc ? () => setReviewOpen(true) : null /* PC uniquement (demande Thomas 24/11) */}
        totalPhotos={totalPhotos}
        zipping={zipping}
        recapRows={recapRows}
        onUpdateRecap={updateRecapField}
        onDeleteRecap={deleteRecapRow}
        onAddCustomRow={addCustomRow}
        onSetRecap={(next) => { recapRef.current = next; onUpdate({ tableauRecap: next }); }}
        onUpdateConclusion={v => onUpdate({ conclusion: v })}
        onUpdateConclusionAlign={a => onUpdate({ conclusionAlign: a })}
        onAnnotScaleChange={(kind, v) => setScale(kind, v)}
        onEditPlan={(locId, epIdx, bg, paths) => setEditingPlan({ locId, epIdx, bg, paths })}
        onAnnotatePhoto={(locId, item, photo) => {
          if (!photo?.data) return;
          setEditingPhoto({ locId, itemId: item.id, photo, bg: photo.data, paths: photo.annotations || [] });
        }}
      />

      {/* ── Photos de la visite → galerie du téléphone ou ZIP (téléphone uniquement) ── */}
      {/* Copie automatique du PDF dans le DET de l'affaire (après le bouton « PDF ») */}
      {autoDrive && (
        <div role="status" data-print="hide" onClick={() => autoDrive.state !== 'busy' && setAutoDrive(null)}
          style={{ position:'fixed', left:'50%', transform:'translateX(-50%)', bottom:'calc(16px + env(safe-area-inset-bottom, 0px))', zIndex:300, maxWidth:'calc(100vw - 32px)', boxSizing:'border-box',
            display:'flex', alignItems:'center', gap:8, padding:'9px 14px', borderRadius:10, fontSize:12.5, lineHeight:1.4, boxShadow:'0 4px 18px rgba(0,0,0,0.18)',
            background: autoDrive.state === 'err' ? '#FEF2F2' : autoDrive.state === 'done' ? '#F0FDF4' : 'white',
            color: autoDrive.state === 'err' ? '#B91C1C' : autoDrive.state === 'done' ? '#15803D' : DA.black,
            border: `1px solid ${autoDrive.state === 'err' ? '#FECACA' : autoDrive.state === 'done' ? '#BBF7D0' : DA.border}` }}>
          {autoDrive.state === 'busy' && <><Ic n="spn" s={13}/> Copie du PDF dans le DET (Drive)…</>}
          {autoDrive.state === 'done' && <span>✓ PDF {autoDrive.replaced ? 'mis à jour' : 'enregistré'} dans <strong>{autoDrive.folderName || 'DET'}</strong>
            {(autoDrive.fileUrl || autoDrive.folderUrl) && <>{' · '}<a href={autoDrive.fileUrl || autoDrive.folderUrl} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()} style={{ color:'#15803D', fontWeight:700 }}>Ouvrir</a></>}</span>}
          {autoDrive.state === 'err' && <span>PDF non copié sur le Drive : {autoDrive.msg}</span>}
        </div>
      )}

      {gallerySheet && (
        <div onClick={() => gallerySheet.step !== 'preparing' && setGallerySheet(null)}
          style={{ position:'fixed', inset:0, zIndex:400, background:'rgba(0,0,0,0.45)', display:'flex', alignItems:'flex-end', justifyContent:'center' }}>
          <div onClick={e => e.stopPropagation()}
            style={{ width:'100%', maxWidth:480, background:'white', borderRadius:'16px 16px 0 0', padding:'18px 16px calc(16px + env(safe-area-inset-bottom, 0px))', boxSizing:'border-box', display:'flex', flexDirection:'column', gap:10 }}>
            <p style={{ margin:'0 0 4px', fontWeight:800, fontSize:15, color:DA.black }}>Photos de la visite ({totalPhotos})</p>
            {gallerySheet.step === 'choose' && (<>
              <button onClick={startGallery} style={{ padding:14, borderRadius:12, border:'none', background:DA.black, color:'white', fontSize:14, fontWeight:700, cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center', gap:8 }}>
                <Ic n="img" s={16}/> Dans la galerie du téléphone
              </button>
              <button onClick={() => { setGallerySheet(null); handleExportPhotos(); }} style={{ padding:14, borderRadius:12, border:`1px solid ${DA.border}`, background:'white', color:DA.black, fontSize:14, fontWeight:700, cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center', gap:8 }}>
                <Ic n="dl" s={16}/> Fichier ZIP
              </button>
            </>)}
            {gallerySheet.step === 'preparing' && (
              <p style={{ margin:0, fontSize:13, color:DA.gray, display:'flex', alignItems:'center', gap:8 }}>
                <Ic n="spn" s={14}/> Préparation des photos… {gallerySheet.n || 0}/{gallerySheet.total || 0}
              </p>
            )}
            {gallerySheet.step === 'ready' && (
              <button onClick={shareReady} style={{ padding:14, borderRadius:12, border:'none', background:DA.red, color:'white', fontSize:14, fontWeight:800, cursor:'pointer' }}>
                Enregistrer {gallerySheet.files.length} photo{gallerySheet.files.length > 1 ? 's' : ''}
              </button>
            )}
            {gallerySheet.step === 'done' && (<>
              <p style={{ margin:0, fontSize:13, color:DA.gray }}>{gallerySheet.msg}</p>
              <button onClick={() => setGallerySheet(null)} style={{ padding:12, borderRadius:12, border:`1px solid ${DA.border}`, background:'white', fontSize:14, fontWeight:700, cursor:'pointer' }}>OK</button>
            </>)}
            {(gallerySheet.step === 'choose' || gallerySheet.step === 'ready') && (
              <button onClick={() => setGallerySheet(null)} style={{ padding:10, border:'none', background:'none', color:DA.grayL, fontSize:13, cursor:'pointer' }}>Annuler</button>
            )}
          </div>
        </div>
      )}

      {/* ── Costar : avis honnête + note sur le rapport complet (PC uniquement) ── */}
      {reviewOpen && (
        <ReviewRequestModal projet={projet} visiteId={visiteId}
          visiteLabel={projet.visiteNom || (projet.dateVisite ? new Date(projet.dateVisite + 'T12:00:00').toLocaleDateString('fr-FR') : '')}
          onClose={() => setReviewOpen(false)}/>
      )}
      {isPc && !exportRef && !editingPlan && !editingPhoto && !annexesOpen && <Costar projet={projet} onOpenObs={(o, note) => previewRef.current?.openItem?.(o.itemId, o.locId, note)}/>}

      {/* ── Annotateur plan (ajustement rapide depuis le rapport) ── */}
      {editingPlan && (
        <Annotator
          bgImage={editingPlan.bg}
          savedPaths={editingPlan.paths}
          exportSizeMultiplier={2}
          initialTool="select"
          title="Ajuster les annotations du plan"
          onClose={() => setEditingPlan(null)}
          onSave={(newPaths) => {
            const updatedLocs = localisations.map(l => {
              if (l.id !== editingPlan.locId) return l;
              if (editingPlan.epIdx === null) {
                return { ...l, planAnnotations: { ...(l.planAnnotations || {}), paths: newPaths, exported: null } };
              }
              return {
                ...l,
                extraPlans: (l.extraPlans || []).map((ep, i) =>
                  i === editingPlan.epIdx ? { ...ep, planAnnotations: { ...(ep.planAnnotations || {}), paths: newPaths, exported: null } } : ep
                ),
              };
            });
            onUpdate({ localisations: updatedLocs });
            setEditingPlan(null);
          }}
        />
      )}

      {/* ── Annotateur photo (retouche rapide depuis le rapport) ── */}
      {editingPhoto && (
        <Annotator
          bgImage={editingPhoto.bg}
          savedPaths={editingPhoto.paths}
          reportFrame={editingPhoto.photo ? { orient: editingPhoto.photo.orient, cropX: editingPhoto.photo.cropX, cropY: editingPhoto.photo.cropY, cropZoom: editingPhoto.photo.cropZoom, fit: !!editingPhoto.photo.cropFit } : null}
          title="Annoter la photo"
          onClose={() => setEditingPhoto(null)}
          onSave={(paths, exported, dims) => {
            const loc = localisations.find(l => l.id === editingPhoto.locId);
            const item = loc?.items?.find(i => i.id === editingPhoto.itemId);
            if (item) {
              // Échelle durable (survit au reload) — même filet que l'éditeur.
              setPhotoAnnotPref(editingPhoto.photo?._id, { annotW: dims?.w, annotH: dims?.h, annotSizeScale: dims?.annotSizeScale });
              if (dims?.reportCrop) setPhotoPref(editingPhoto.photo?._id, dims.reportCrop); // cadre du rapport déplacé
              // Matcher par _id (stable) plutôt que par référence objet : si item.photos a été
              // régénéré entre-temps (hydratation/poll), la référence ne matchait plus → l'annotation
              // était silencieusement perdue. Repli sur la référence si pas d'_id (aucune régression).
              const target = editingPhoto.photo;
              const updatedPhotos = (item.photos || []).map(p =>
                // (sans _id : référence, ou même image — le rapport peut présenter une COPIE de la photo
                //  avec son format détecté automatiquement, cf. photoAutoOrient.js)
                (target?._id != null ? p._id === target._id : (p === target || (!!p.data && p.data === target?.data)))
                  ? { ...p, annotations: paths, annotated: exported, annotW: dims?.w, annotH: dims?.h, annotSizeScale: dims?.annotSizeScale ?? null, ...(dims?.reportCrop || {}) }
                  : p);
              onUpdateItem(editingPhoto.locId, editingPhoto.itemId, { photos: updatedPhotos, _photosHydrated: true });
            }
            setEditingPhoto(null);
          }}
        />
      )}

      {/* ── Annexes PDF ── */}
      {annexesOpen && (
        <AnnexesModal
          annexes={annexes}
          projetNom={projet.nom || ''}
          projetId={projet.id || null}
          onAdd={(meta) => onUpdate({ annexes: [...(projet.annexes || []), meta] })}
          onDelete={(id) => onUpdate({ annexes: (projet.annexes || []).filter(a => a.id !== id) })}
          onClose={() => setAnnexesOpen(false)}
        />
      )}
    </div>
  );
}
