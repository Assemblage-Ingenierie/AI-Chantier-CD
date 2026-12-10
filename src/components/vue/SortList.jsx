import React, { useState, useRef, useEffect } from 'react';
import { DA, URGENCE, SUIVI, isBrouillon } from '../../lib/constants.js';
import { Ic, Badge, BadgeSuivi } from '../ui/Icons.jsx';
import { renderMarkup } from '../../lib/markup.jsx';
import { drawAnnotationPaths } from './Annotator.jsx';
import { resolveCommentHtml } from '../../lib/storage.js';
import ThumbImg, { useThumb } from '../ui/ThumbImg.jsx';
import { photoShownSrc } from '../../lib/photoSrc.js';
import ObsDatesControl from '../ui/ObsDatesControl.jsx';
import ObsDatesChip from '../ui/ObsDatesChip.jsx';
import { obsDatesInfo } from '../../lib/obsDates.js';
import { getPlanDrag, endPlanDrag } from '../../lib/planDrag.js';
import { getObsDrag, startObsDrag, markObsDropped, endObsDrag } from '../../lib/obsDrag.js';
import { isSelected as isPhotoSelected } from '../../lib/photoMulti.js';

const isDesktop = typeof window !== 'undefined' && window.innerWidth >= 900;

// Charge de drag d'une photo PARTAGÉE entre instances de SortList (une par zone). Le
// dataTransfer 'text/photo' ne se relit pas toujours au drop d'une AUTRE zone (getData renvoie
// '' selon le navigateur), et le ref local est nul dans l'instance cible → le dépôt était ignoré
// (« ça ne me la met pas », Thomas). Ce payload module-level survit à la traversée des zones.
let _photoDragPayload = null;

// ── AUTO-SCROLL pendant un glisser de photo (demande Thomas : « si ma photo est en haut/bas
//    hors écran, ça scrolle tout seul »). Une SEULE boucle module-level quel que soit le nombre
//    d'instances de SortList, active uniquement pendant un glisser de photo (_photoDragPayload).
//    Le dragover HTML5 ne se répète pas curseur immobile → on entretient le défilement en rAF. ──
if (typeof window !== 'undefined') {
  let dragY = 0, dragX = 0, rafId = null, scroller = null;
  const EDGE = 90, MAXV = 24; // px : zone sensible et vitesse max
  const findScroller = (x, y) => {
    let el = document.elementFromPoint(x, y);
    while (el && el !== document.body) {
      const s = getComputedStyle(el);
      if (/(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 4) return el;
      el = el.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  };
  const isRoot = (el) => el === document.scrollingElement || el === document.documentElement || el === document.body;
  const step = () => {
    if (!(_photoDragPayload || getPlanDrag()) || !scroller) { rafId = null; return; }
    const top = isRoot(scroller) ? 0 : scroller.getBoundingClientRect().top;
    const bottom = isRoot(scroller) ? window.innerHeight : scroller.getBoundingClientRect().bottom;
    let v = 0;
    if (dragY < top + EDGE) v = -MAXV * Math.min(1, (top + EDGE - dragY) / EDGE);
    else if (dragY > bottom - EDGE) v = MAXV * Math.min(1, (dragY - (bottom - EDGE)) / EDGE);
    if (v) { if (isRoot(scroller)) window.scrollBy(0, v); else scroller.scrollBy(0, v); }
    rafId = requestAnimationFrame(step);
  };
  const stop = () => { if (rafId != null) cancelAnimationFrame(rafId); rafId = null; scroller = null; };
  window.addEventListener('dragover', (e) => {
    if (!_photoDragPayload && !getPlanDrag()) return;
    e.preventDefault(); // autorise le survol partout (sinon certains navigateurs bloquent le drag hors cible)
    dragY = e.clientY; dragX = e.clientX;
    // Re-cherche la zone scrollable sous le curseur à chaque mouvement : on suit le curseur
    // même s'il passe d'une zone à l'autre (plus robuste qu'un cache figé).
    const s = findScroller(dragX, dragY);
    if (s) scroller = s;
    if (rafId == null) rafId = requestAnimationFrame(step);
  });
  window.addEventListener('ai-photo-drag-end', stop);
  window.addEventListener('dragend', stop);
  window.addEventListener('drop', stop);
}

// Échelles PHOTOS réglées par l'utilisateur (curseurs de l'annotateur photo et de l'onglet
// Rapport — mêmes clés localStorage, mêmes bornes).
function readPhotoAnnotScales() {
  const rd = (k) => { try { const v = parseFloat(localStorage.getItem(k) ?? '1'); return isNaN(v) ? 1 : Math.max(0.3, Math.min(5, v)); } catch { return 1; } };
  return { text: rd('chantierai_scale_photo_text'), symbol: rd('chantierai_scale_photo_symbol'), shape: rd('chantierai_scale_photo_shape') };
}

// Vignette photo de l'éditeur. Affiche le composite cuit (ph.annotated) s'il existe. Sinon,
// si la photo porte des annotations (paths) mais que le composite manque (upload jamais abouti),
// on superpose un CANVAS qui dessine UNIQUEMENT les annotations (pas l'image) par-dessus la photo
// — exactement comme l'aperçu rapport. Crucial : on ne lit jamais les pixels de l'image (pas de
// toDataURL), donc le canvas n'est jamais « tainted » par l'URL signée cross-origin de Supabase
// (la 1re version cuisait image + paths → toDataURL levait une SecurityError → repli sur la photo
// nue → « je n'ai plus rien »). Même échelle que le rapport/plans : annotSizeScale figé sinon
// largeur naturelle / 1400. L'alignement est exact tant que la vignette n'est pas rognée
// (width:auto → ratio naturel conservé), ce qui est le cas courant.
function AnnotatedThumb({ photo, imgStyle, onOpen, startLP, endLP, lpRef }) {
  const cvRef = useRef(null);
  const [dims, setDims] = useState(null);
  const [imgLoaded, setImgLoaded] = useState(false);
  const imgElRef = useRef(null);
  // Annotations dessinées EN DIRECT sur la photo brute, aux échelles PHOTOS réglées par
  // l'utilisateur (comme le rapport) — retour Thomas : le composite « cuit » (photo.annotated)
  // gardait l'échelle du moment de l'annotation (texte « tout gros, mal rangé »). Le composite
  // reste affiché en attendant (et en repli s'il n'y a pas de photo brute).
  const hasAnnot = photo.annotations?.length > 0 && !!photo.data;
  const [scales, setScales] = useState(readPhotoAnnotScales);
  useEffect(() => {
    const upd = () => setScales(prev => { const n = readPhotoAnnotScales(); return (n.text === prev.text && n.symbol === prev.symbol && n.shape === prev.shape) ? prev : n; });
    window.addEventListener('chantierai:annotscale', upd);
    window.addEventListener('storage', upd);
    return () => { window.removeEventListener('chantierai:annotscale', upd); window.removeEventListener('storage', upd); };
  }, []);

  // Repère des paths : dimensions d'export mémorisées (annotW/annotH, comme le rapport), sinon
  // dimensions naturelles — lecture de naturalWidth/Height seulement, jamais les pixels
  // (cross-origin autorisé, aucun canvas « tainted »).
  useEffect(() => {
    if (!hasAnnot) { setDims(null); return; }
    if (photo.annotW && photo.annotH) { setDims({ w: photo.annotW, h: photo.annotH }); return; }
    let cancelled = false;
    const img = new window.Image();
    img.onload = () => { if (!cancelled && img.naturalWidth) setDims({ w: img.naturalWidth, h: img.naturalHeight }); };
    img.src = photo.data;
    return () => { cancelled = true; };
  }, [hasAnnot, photo.data, photo.annotW, photo.annotH]);

  useEffect(() => {
    const cv = cvRef.current;
    if (!cv || !dims) return;
    cv.width = dims.w; cv.height = dims.h;
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, dims.w, dims.h);
    // Même formule que le rapport (PhotoAnnotCanvas) : base = largeur / 1400 × curseurs PHOTOS.
    const b = dims.w / 1400;
    drawAnnotationPaths(ctx, photo.annotations, { text: b * scales.text, symbol: b * scales.symbol, shape: scales.shape }, b * scales.symbol);
  }, [dims, photo.annotations, scales]);

  // fullSrc = photo d'origine (aperçu plein écran à l'appui long) ; src = VIGNETTE allégée
  // affichée dans la grille (~6-10× plus légère, repli automatique sur l'original).
  const fullSrc = photoShownSrc(photo);
  const live = hasAnnot && !!dims;           // photo brute + annotations en direct
  const thumb = useThumb(live ? photo.data : fullSrc, 640);
  const src = thumb.src;
  // Squelette gris tant que la vignette n'est pas chargée : quand BEAUCOUP de photos chargent en
  // même temps (file d'attente réseau du navigateur), on voit des cases grises qui se remplissent
  // au lieu d'un écran blanc « on voit rien » (retour Thomas). Prend en compte le cache navigateur.
  useEffect(() => {
    const el = imgElRef.current;
    setImgLoaded(!!(el && el.complete && el.naturalWidth > 0));
  }, [src]);
  // Tuile « pleine largeur » (grille mobile 2 colonnes) quand imgStyle demande width:100% :
  // le span doit alors être block et occuper 100% de la cellule (sinon inline-block se rétrécit
  // au contenu et la photo ne remplit pas sa colonne). Desktop (width:auto) → inchangé.
  const fill = imgStyle?.width === '100%';
  return (
    <span style={{ position:'relative', display: fill ? 'block' : 'inline-block', width: fill ? '100%' : undefined, flexShrink:0, lineHeight:0 }}>
      {!imgLoaded && (
        <span aria-hidden="true" style={{ position:'absolute', inset:0, background:'#ECECEC', borderRadius: imgStyle?.borderRadius, display:'block' }}/>
      )}
      <img ref={imgElRef} src={src} alt="" draggable={false} loading="lazy" decoding="async"
        onLoad={() => { thumb.onLoad(); setImgLoaded(true); }} onError={() => { if (!thumb.onError()) setImgLoaded(true); }}
        onPointerDown={e => { e.stopPropagation(); startLP(fullSrc); }}
        onPointerUp={endLP} onPointerLeave={endLP} onPointerCancel={endLP}
        onClick={e => { e.stopPropagation(); if (lpRef.current.fired) { lpRef.current.fired = false; return; } onOpen(e); }}
        style={{ ...imgStyle, opacity: imgLoaded ? 1 : 0, transition:'opacity 0.2s ease' }}/>
      {live && (
        <canvas ref={cvRef} style={{ position:'absolute', inset:0, width:'100%', height:'100%', pointerEvents:'none', borderRadius: imgStyle?.borderRadius }}/>
      )}
    </span>
  );
}

export default function SortList({ items, locId = null, compactEmpty = false, visitDate = null, liveDrafts = null, onReorder, onEdit, onDelete, onAnnotatePhoto, onDeletePhoto, onReorderPhoto, onMovePhotoAcross, onOpenItemPlan, onDropPlan = null, onMoveItemAcross = null, onTouchDragStart = null, photoSel = null, onTogglePhotoSel = null, onDeleteSelPhotos = null, onMoveSelPhotos = null }) {
  const [confirmDelId, setConfirmDelId] = useState(null);
  const [confirmDelPhoto, setConfirmDelPhoto] = useState(null); // { item, photoIdx }
  const [lightbox, setLightbox]         = useState(null);
  const [photoZoom, setPhotoZoom]       = useState(null); // src de l'aperçu plein écran (appui long)
  const photoDragRef = useRef(null);                      // { itemId, from } réordonnancement photos
  const photoLP      = useRef({ timer: null, fired: false }); // appui long sur une photo
  // Un glisser de photo est-il en cours ? (n'importe où dans la visite) → révèle une zone de
  // dépôt sur les observations SANS photo, pour pouvoir y déposer une photo (demande Thomas :
  // « déposer dans un cadre vide ne marchait pas »). Signalé par événement window car il y a
  // une instance de SortList PAR zone → le drag traverse les instances.
  const [photoDragging, setPhotoDragging] = useState(false);
  // Point de dépôt d'une photo glissée (PC) : { itemId, idx } = observation visée et position
  // d'insertion (idx = nb de photos → à la fin, ce qui ouvre un nouveau rang si le rang est plein).
  // Retour Thomas 29/10 : « plein de fois je dépose et ça ne fait rien, ce n'est pas pile au bon
  // endroit » → TOUTE la carte de l'observation accepte la photo, et un trait rouge montre où
  // elle va s'insérer. dropRef = copie synchrone (le drop peut arriver avant le re-rendu).
  const [photoDrop, setPhotoDrop] = useState(null);
  const dropRef = useRef(null);
  const [dragSrc, setDragSrc] = useState(null); // { itemId, idx } photo en cours de glisser (atténuée)
  // Glisser d'un PLAN (poignée d'une miniature de plan, cf. VueProjet) : observation visée (liseré rouge).
  const [planDropId, setPlanDropId] = useState(null);
  useEffect(() => {
    const off = () => setPlanDropId(null);
    window.addEventListener('ai-plan-drag-end', off);
    return () => window.removeEventListener('ai-plan-drag-end', off);
  }, []);
  const listMarkRef = useRef(Symbol('sortlist'));
  const setDrop = (itemId, idx) => {
    const cur = dropRef.current;
    if (cur && cur.itemId === itemId && cur.idx === idx) return;
    dropRef.current = itemId == null ? null : { itemId, idx };
    setPhotoDrop(dropRef.current);
  };

  // Images COLLÉES dans les commentaires : leur URL signée expire → on la RE-SIGNE pour
  // l'affichage (comme l'éditeur le fait). Sans ça, une image collée (surtout d'une session
  // précédente) ne se chargeait pas dans la liste → « l'image n'apparaît pas » (Thomas).
  const [resolvedComments, setResolvedComments] = useState({}); // { itemId: { src, html } }
  useEffect(() => {
    const toResolve = (items || []).filter(it => it.commentaire && it.commentaire.includes('data-cimg'));
    if (!toResolve.length) return;
    let cancelled = false;
    (async () => {
      for (const it of toResolve) {
        if (resolvedComments[it.id]?.src === it.commentaire) continue; // déjà résolu pour ce contenu
        try {
          const html = await resolveCommentHtml(it.commentaire);
          if (cancelled) return;
          setResolvedComments(prev => ({ ...prev, [it.id]: { src: it.commentaire, html } }));
        } catch { /* garde le brut en repli */ }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);
  const commentFor = (it) => (resolvedComments[it.id]?.src === it.commentaire ? resolvedComments[it.id].html : it.commentaire);
  useEffect(() => {
    const on = () => setPhotoDragging(true);
    const off = () => { setPhotoDragging(false); setDragSrc(null); dropRef.current = null; setPhotoDrop(null); };
    // Curseur sorti des observations de CETTE liste → plus de point de dépôt affiché ici.
    const over = (e) => { if (_photoDragPayload && e._aiPhotoList !== listMarkRef.current && dropRef.current) { dropRef.current = null; setPhotoDrop(null); } };
    window.addEventListener('ai-photo-drag-start', on);
    window.addEventListener('ai-photo-drag-end', off);
    window.addEventListener('dragover', over);
    return () => { window.removeEventListener('ai-photo-drag-start', on); window.removeEventListener('ai-photo-drag-end', off); window.removeEventListener('dragover', over); };
  }, []);

  const readPhotoPayload = (e) => {
    let d = null; try { d = JSON.parse(e.dataTransfer.getData('text/photo')); } catch { /* repli */ }
    return d || photoDragRef.current || _photoDragPayload;
  };
  // Dépose la photo glissée dans `item` à la position d'insertion `ins` (0…nb photos).
  const dropPhotoInto = (item, ins, d) => {
    if (!d) return;
    // Glisser d'une photo SÉLECTIONNÉE (Ctrl + clic, PC) → toute la sélection suit.
    if (d.multi && onMoveSelPhotos) { onMoveSelPhotos(locId, item.id, ins); return; }
    if (d.fromItemId === item.id) {
      const to = ins > d.fromPhotoIdx ? ins - 1 : ins;
      reorderPhotos(item, d.fromPhotoIdx, Math.min(to, (item.photos || []).length - 1));
    } else {
      onMovePhotoAcross?.(d.fromLocId, d.fromItemId, d.fromPhotoIdx, locId, item.id, ins);
    }
  };

  // Réordonne les photos d'un item (déplace from → to) puis remonte au parent.
  const reorderPhotos = (item, from, to) => {
    const photos = [...(item.photos || [])];
    if (from < 0 || to < 0 || from >= photos.length || to >= photos.length || from === to) return;
    const [m] = photos.splice(from, 1);
    photos.splice(to, 0, m);
    onReorderPhoto?.(item, photos);
  };

  const startPhotoLP = (src) => {
    clearTimeout(photoLP.current.timer);
    photoLP.current.fired = false;
    photoLP.current.timer = setTimeout(() => { photoLP.current.fired = true; setPhotoZoom(src); }, 280);
  };
  const endPhotoLP = () => { clearTimeout(photoLP.current.timer); setPhotoZoom(null); };
  useEffect(() => () => clearTimeout(photoLP.current.timer), []);

  // ── Drag state ─────────────────────────────────────────────────────────────
  const [dragIdx, setDragIdx]   = useState(null);
  const [overIdx, setOverIdx]   = useState(null);
  const dragDidMoveRef          = useRef(false); // évite onClick après drag
  const listRef                 = useRef();

  // ── HTML5 drag (desktop) ───────────────────────────────────────────────────
  const onDragStart = (i) => { setDragIdx(i); dragDidMoveRef.current = false; };
  const onDragEnter = (i) => { setOverIdx(i); dragDidMoveRef.current = true; };
  const onDragEnd   = ()  => {
    const dropped = getObsDrag()?.dropped; // déposée dans une AUTRE zone → rien à réordonner ici
    endObsDrag();
    if (!dropped && dragIdx !== null && overIdx !== null && dragIdx !== overIdx) {
      const n = [...items];
      const [m] = n.splice(dragIdx, 1);
      n.splice(overIdx, 0, m);
      onReorder(n);
    }
    setDragIdx(null); setOverIdx(null);
  };

  // ── Observation venue d'une AUTRE zone (PC, demande Thomas 16/11) ───────────
  // obsFrom = zone d'origine de l'observation glissée (révèle la zone de dépôt d'une zone VIDE).
  // overIdx sert aussi de point d'insertion (items.length = à la fin).
  const [obsFrom, setObsFrom] = useState(null);
  const dragIdxRef = useRef(null);
  dragIdxRef.current = dragIdx;
  const obsListMark = useRef(Symbol('obslist'));
  const isCrossObs = () => { const d = getObsDrag(); return !!(d && onMoveItemAcross && d.fromLocId !== locId); };
  useEffect(() => {
    const on = () => setObsFrom(getObsDrag()?.fromLocId ?? null);
    const off = () => { setObsFrom(null); setOverIdx(prev => (dragIdxRef.current === null ? null : prev)); };
    // Curseur sorti de CETTE liste → plus de point d'insertion affiché ici.
    const over = (e) => { if (getObsDrag() && e._aiObsList !== obsListMark.current && dragIdxRef.current === null) setOverIdx(prev => (prev === null ? prev : null)); };
    window.addEventListener('ai-obs-drag-start', on);
    window.addEventListener('ai-obs-drag-end', off);
    window.addEventListener('dragover', over);
    return () => { window.removeEventListener('ai-obs-drag-start', on); window.removeEventListener('ai-obs-drag-end', off); window.removeEventListener('dragover', over); };
  }, []);
  const dropObsHere = (e, at) => {
    const d = getObsDrag();
    if (!d || !isCrossObs()) return false;
    e.preventDefault(); e.stopPropagation();
    markObsDropped();
    setOverIdx(null);
    onMoveItemAcross(d.fromLocId, d.itemId, locId, Math.max(0, Math.min(at ?? items.length, items.length)));
    return true;
  };

  // ── Touch drag (mobile) ────────────────────────────────────────────────────
  const touchDragRef    = useRef(null); // { idx, startY, curOverIdx }
  const ghostRef        = useRef(null);
  const wrapperRef      = useRef(null);

  useEffect(() => () => { ghostRef.current?.remove(); }, []);

  // Attache touchmove avec { passive: false } pour pouvoir appeler preventDefault sans warning
  useEffect(() => {
    onGripTouchMoveRef.current = onGripTouchMove;
    onGripTouchEndRef.current  = onGripTouchEnd;
  });
  useEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;
    const move   = (e) => onGripTouchMoveRef.current(e);
    const end    = (e) => onGripTouchEndRef.current(e);
    el.addEventListener('touchmove',   move, { passive: false });
    el.addEventListener('touchend',    end);
    el.addEventListener('touchcancel', end);
    return () => {
      el.removeEventListener('touchmove',   move);
      el.removeEventListener('touchend',    end);
      el.removeEventListener('touchcancel', end);
    };
  }, []);

  const onGripTouchStart = (e, idx) => {
    // touchAction:'none' on the grip already prevents scroll — no preventDefault needed here
    const touch = e.touches[0];
    dragDidMoveRef.current = false;
    touchDragRef.current = { idx, startY: touch.clientY, curOverIdx: idx };
    setDragIdx(idx);

    // Créer un ghost visuel
    const row = listRef.current?.children[idx];
    if (row) {
      const clone = row.cloneNode(true);
      clone.style.cssText = `position:fixed;left:${row.getBoundingClientRect().left}px;top:${touch.clientY - row.offsetHeight/2}px;width:${row.offsetWidth}px;opacity:0.85;background:white;boxShadow:0 8px 24px rgba(0,0,0,0.25);borderRadius:8px;zIndex:9998;pointerEvents:none;border:2px solid ${DA.red};`;
      document.body.appendChild(clone);
      ghostRef.current = clone;
    }
  };

  const onGripTouchMoveRef = useRef(null);
  const onGripTouchEndRef  = useRef(null);

  const onGripTouchMove = (e) => {
    if (!touchDragRef.current) return;
    e.preventDefault(); // { passive: false } set via useEffect below
    const touch = e.touches[0];
    dragDidMoveRef.current = true;

    // Déplacer le ghost
    if (ghostRef.current) {
      const row = listRef.current?.children[touchDragRef.current.idx];
      if (row) ghostRef.current.style.top = `${touch.clientY - row.offsetHeight/2}px`;
    }

    // Trouver sur quel item on est
    if (!listRef.current) return;
    const listRect = listRef.current.getBoundingClientRect();
    const relY = touch.clientY - listRect.top;
    let cumH = 0;
    let newOver = items.length - 1;
    for (let j = 0; j < listRef.current.children.length; j++) {
      const h = listRef.current.children[j].offsetHeight;
      if (relY < cumH + h / 2) { newOver = j; break; }
      cumH += h;
    }
    touchDragRef.current.curOverIdx = newOver;
    setOverIdx(newOver);
  };

  const onGripTouchEnd = () => {
    if (ghostRef.current) { ghostRef.current.remove(); ghostRef.current = null; }
    if (!touchDragRef.current) return;
    const { idx, curOverIdx } = touchDragRef.current;
    touchDragRef.current = null;
    if (dragDidMoveRef.current && idx !== curOverIdx) {
      const n = [...items];
      const [m] = n.splice(idx, 1);
      n.splice(curOverIdx, 0, m);
      onReorder(n);
    }
    setDragIdx(null); setOverIdx(null);
  };

  return (
    <>
    {/* Aperçu plein écran pendant l'appui long sur une photo — se ferme au relâchement */}
    {photoZoom && (
      <div style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.95)', zIndex:10000, display:'flex', alignItems:'center', justifyContent:'center', pointerEvents:'none' }}>
        <img src={photoZoom} alt="" style={{ maxWidth:'96vw', maxHeight:'94vh', objectFit:'contain', borderRadius:6, boxShadow:'0 8px 50px rgba(0,0,0,0.7)' }}/>
      </div>
    )}
    {lightbox && (
      <div onClick={() => setLightbox(null)}
        style={{ position:'fixed',inset:0,background:'rgba(0,0,0,0.96)',zIndex:9999,display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',gap:12 }}>
        <img src={photoShownSrc(lightbox.photos[lightbox.idx])} alt=""
          style={{ maxWidth:'100%',maxHeight:'72vh',objectFit:'contain',borderRadius:6 }}/>
        {lightbox.photos.length > 1 && (
          <div style={{ display:'flex',gap:6,flexWrap:'wrap',justifyContent:'center',padding:'0 16px' }}
            onClick={e => e.stopPropagation()}>
            {lightbox.photos.map((ph, pi) => (
              <ThumbImg key={pi} src={photoShownSrc(ph)} width={320} alt=""
                onClick={() => setLightbox(v => ({ ...v, idx: pi }))}
                style={{ width:44,height:44,objectFit:'cover',borderRadius:5,cursor:'pointer',border:`2px solid ${lightbox.idx===pi?'white':'transparent'}`,opacity:lightbox.idx===pi?1:0.5,transition:'all 0.1s' }}/>
            ))}
          </div>
        )}
        <div style={{ display:'flex',alignItems:'center',gap:12 }} onClick={e => e.stopPropagation()}>
          {onAnnotatePhoto && lightbox.item && (
            <button
              onClick={() => {
                const ph = lightbox.photos[lightbox.idx];
                const realIdx = (lightbox.item.photos || []).indexOf(ph);
                setLightbox(null);
                onAnnotatePhoto(lightbox.item, realIdx >= 0 ? realIdx : lightbox.idx);
              }}
              style={{ background:DA.red,color:'white',border:'none',borderRadius:8,padding:'9px 16px',fontSize:13,fontWeight:700,display:'flex',alignItems:'center',gap:6,cursor:'pointer' }}>
              <Ic n="pen" s={14}/> Annoter cette photo
            </button>
          )}
          <p style={{ color:'rgba(255,255,255,0.35)',fontSize:11,margin:0 }}>Toucher ailleurs pour fermer</p>
        </div>
      </div>
    )}

    <div ref={wrapperRef}
      // Observation d'une autre zone glissée sur la liste (hors cartes : vide, zone sans
      // observation…) → déposée à la FIN de cette zone.
      onDragOver={e => {
        if (!isCrossObs()) return;
        e.preventDefault();
        e.nativeEvent._aiObsList = obsListMark.current;
        if (!e.nativeEvent._aiObsCard && overIdx !== items.length) setOverIdx(items.length);
      }}
      onDrop={e => { if (isCrossObs()) dropObsHere(e, overIdx ?? items.length); }}>
      {/* Zone GROUPE (« R+4 ») sans observation propre : simple lien discret — ses sous-zones
          portent le contenu, pas de gros encart vide (Règle 5 : écran épuré). */}
      {items.length === 0 && compactEmpty && (
        <button onClick={() => onEdit(null)} style={{ width:'100%', display:'flex', alignItems:'center', justifyContent:'center', gap:5, padding:'10px 14px', background:'white', border:'none', borderBottom:`1px solid ${DA.border}`, color:DA.red, fontSize:13, fontWeight:700, cursor:'pointer' }}>
          <Ic n="plus" s={13}/> Observation sur toute la zone
        </button>
      )}
      {items.length === 0 && !compactEmpty && (
        <div style={{ padding:'24px 16px',textAlign:'center',borderBottom:`1px solid ${DA.border}`,
          ...(obsFrom && obsFrom !== locId && onMoveItemAcross ? { background: overIdx === 0 ? DA.redL : '#FAFAFA', boxShadow:`inset 0 0 0 2px ${overIdx === 0 ? DA.red : DA.border}`, transition:'background 0.1s' } : {}) }}>
          <p style={{ fontSize:14,color: obsFrom && obsFrom !== locId && onMoveItemAcross ? DA.red : DA.grayL,margin:'0 0 14px', fontWeight: obsFrom && obsFrom !== locId && onMoveItemAcross ? 700 : 400 }}>
            {obsFrom && obsFrom !== locId && onMoveItemAcross ? 'Déposer l\'observation ici' : 'Aucune observation dans cette zone'}
          </p>
          <button onClick={() => onEdit(null)} style={{ display:'inline-flex',alignItems:'center',gap:6,padding:'12px 22px',background:DA.red,color:'white',borderRadius:20,border:'none',fontSize:15,fontWeight:700,cursor:'pointer' }}>
            <Ic n="plus" s={15}/> Ajouter la 1ère observation
          </button>
        </div>
      )}

      <div ref={listRef}>
        {items.map((item, i) => {
          const isDragging = dragIdx === i;
          const isOver     = overIdx === i && dragIdx !== i;
          const ICON_BTN   = 38; // taille commune aux icônes d'action — ALIGNÉE sur l'en-tête de zone (38px)
          // Brouillon : observation gardée pour soi (onglet Visite uniquement, jamais dans le
          // rapport) → ligne grisée.
          const draft      = isBrouillon(item);
          return (
            <div key={item.id}
              draggable
              onDragStart={e => {
                // Glisser d'une PHOTO ou d'un PLAN de la carte : ce n'est pas l'observation qui bouge.
                if (_photoDragPayload || getPlanDrag()) return;
                onDragStart(i);
                if (onMoveItemAcross) {
                  startObsDrag({ fromLocId: locId, itemId: item.id });
                  try { e.dataTransfer.setData('text/obs', item.id); e.dataTransfer.effectAllowed = 'move'; } catch { /* ignore */ }
                }
                // Image de glisser = l'EN-TÊTE seul (titre + badges), pas toute la carte avec ses
                // photos, qui masquait les endroits où lâcher (comme pour les zones).
                try { const head = e.currentTarget.querySelector('[data-obs-head]'); if (head) e.dataTransfer.setDragImage(head, 20, 20); } catch { /* ignore */ }
              }}
              onDragEnter={() => {
                if (_photoDragPayload || getPlanDrag()) return;
                if (isCrossObs()) { setOverIdx(i); return; } // observation d'une autre zone : insérée AVANT cette carte
                onDragEnter(i);
              }}
              onDragEnd={onDragEnd}
              // Filet : glisser annulé par le navigateur (pas de dragend) → la ligne ne reste pas grisée.
              onMouseUp={() => { if (dragIdx !== null) { setDragIdx(null); setOverIdx(null); } }}
              onDragOver={e => {
                e.preventDefault();
                if (isCrossObs()) { e.nativeEvent._aiObsCard = true; e.nativeEvent._aiObsList = obsListMark.current; if (overIdx !== i) setOverIdx(i); }
                // Plan glissé au-dessus de la carte → cette observation le recevra.
                if (getPlanDrag() && onDropPlan) { e.stopPropagation(); if (planDropId !== item.id) setPlanDropId(item.id); return; }
                // Photo glissée au-dessus de la carte (hors vignettes) → dépôt à la FIN.
                if (_photoDragPayload && (onMovePhotoAcross || onReorderPhoto)) {
                  e.nativeEvent._aiPhotoList = listMarkRef.current;
                  if (!e.nativeEvent._aiPhotoTile) setDrop(item.id, (item.photos || []).length);
                }
              }}
              onDrop={e => {
                if (dropObsHere(e, overIdx ?? i)) return; // observation venue d'une autre zone
                if (getPlanDrag()) {
                  e.preventDefault(); e.stopPropagation();
                  const d = getPlanDrag();
                  endPlanDrag();
                  onDropPlan?.(d, { kind: 'item', locId, itemId: item.id });
                  return;
                }
                if (!_photoDragPayload && !e.dataTransfer.types.includes('text/photo')) return;
                e.preventDefault(); e.stopPropagation();
                const d = readPhotoPayload(e);
                const tgt = dropRef.current;
                const ins = tgt && tgt.itemId === item.id ? tgt.idx : (item.photos || []).length;
                photoDragRef.current = null; dropRef.current = null; setPhotoDrop(null);
                if (!d) return;
                if (d.fromItemId !== item.id && !onMovePhotoAcross) return;
                dropPhotoInto(item, ins, d);
              }}
              onClick={() => { if (dragDidMoveRef.current) { dragDidMoveRef.current = false; return; } onEdit(item); }}
              style={{
                display:'flex', alignItems:'flex-start', gap: isDesktop ? 12 : 8,
                padding: isDesktop ? '18px 18px 18px 8px' : '14px 18px 14px 6px',
                borderBottom:`1px solid ${DA.border}`,
                borderLeft:`4px solid ${draft ? '#D1D5DB' : (URGENCE[item.urgence]?.dot || DA.border)}`,
                cursor:'pointer',
                background: isDragging ? '#f0f0f0' : isOver ? DA.redL : draft ? '#F3F4F6' : 'white',
                // Observation visée par une photo / un plan glissé : liseré intérieur rouge (où il va atterrir).
                boxShadow: (photoDrop?.itemId === item.id || planDropId === item.id) ? `inset 0 0 0 2px ${DA.red}` : 'none',
                borderTop: isOver ? `2px solid ${DA.red}` : 'none',
                opacity: isDragging ? 0.45 : 1,
                transition: 'background 0.08s, opacity 0.08s',
              }}>

              {/* ── Poignée drag ── */}
              <div
                // Téléphone : l'hôte ouvre le déplacement « zones repliées » (ObsTouchMover) qui
                // permet de changer de zone ET de réordonner. Sinon : réordonnancement local.
                onTouchStart={e => { if (onTouchDragStart && e.touches?.[0]) { onTouchDragStart(item, e.touches[0]); return; } onGripTouchStart(e, i); }}
                onClick={e => e.stopPropagation()}
                style={{
                  flexShrink:0, alignSelf:'center',
                  padding:'6px 4px', cursor:'grab', touchAction:'none',
                  color:'#bbb', display:'flex', alignItems:'center',
                }}>
                <Ic n="grp" s={isDesktop ? 18 : 16}/>
              </div>

              {/* ── Content ── */}
              <div style={{ flex:1, minWidth:0 }}>
                {/* En-tête : titre + badges à gauche, icônes d'action (plan / suppr.) à droite,
                    SUR la même ligne que le titre. Ainsi le commentaire et les photos prennent
                    TOUTE la largeur du contenu en dessous (avant, la colonne d'icônes à droite
                    rognait ~90px sur texte ET photos → écran mal optimisé, retour Thomas). */}
                <div data-obs-head="1" style={{ display:'flex', alignItems:'flex-start', gap:8, background:'inherit' }}>
                  <div style={{ flex:1, minWidth:0 }}>
                    <div style={{ display:'flex', alignItems:'center', gap:8, minWidth:0, flexWrap:'wrap', rowGap:4 }}>
                      <p style={{ fontSize: isDesktop ? 16 : 15, fontWeight:700, color: draft ? DA.grayL : DA.black, overflow:'hidden', margin:0, minWidth:0, maxWidth:'100%',
                        // Téléphone : intitulé sur 2 lignes max (au lieu de « Fissure poutre B… » — diag 30/11).
                        ...(isDesktop ? { textOverflow:'ellipsis', whiteSpace:'nowrap' } : { display:'-webkit-box', WebkitLineClamp:2, WebkitBoxOrient:'vertical', wordBreak:'break-word', lineHeight:1.25 }) }}>{liveDrafts?.[item.id] && typeof liveDrafts[item.id].titre === 'string' ? liveDrafts[item.id].titre : item.titre}</p>
                      {/* Frappe en direct d'un collègue (lib/presence.js) : son prénom, à sa couleur. */}
                      {liveDrafts?.[item.id] && (
                        <span title={`${liveDrafts[item.id].name} est en train d'écrire (pas encore enregistré)`}
                          style={{ display:'inline-flex', alignItems:'center', gap:4, padding:'1px 8px 1px 2px', borderRadius:20, background:liveDrafts[item.id].color, color:'white', fontSize:11, fontWeight:700, flexShrink:0 }}>
                          <span style={{ width:16, height:16, borderRadius:'50%', overflow:'hidden', background:'rgba(255,255,255,0.25)', display:'inline-flex', alignItems:'center', justifyContent:'center', fontSize:8 }}>
                            {liveDrafts[item.id].avatar ? <img src={liveDrafts[item.id].avatar} alt="" referrerPolicy="no-referrer" style={{ width:'100%', height:'100%', objectFit:'cover' }}/> : liveDrafts[item.id].initials}
                          </span>
                          {liveDrafts[item.id].first} écrit…
                        </span>
                      )}
                      {/* Dates de suivi : sur la ligne du titre, à la MÊME taille, en rouge (choix Thomas).
                          Téléphone : sur sa propre ligne sous l'en-tête (sinon elle passe sous les boutons). */}
                      {isDesktop && (() => { const info = obsDatesInfo(item, visitDate); return info ? <ObsDatesChip info={info} fontSize={16}/> : null; })()}
                    </div>
                    <div style={{ display:'flex', alignItems:'center', gap:6, marginTop: isDesktop ? 5 : 4, flexWrap:'wrap' }}>
                      {/* Statut Rapport / Brouillon — sur la MÊME ligne que les badges (demande Thomas).
                          Rapport = ROUGE (publiée au rapport) ; Brouillon = GRIS (au clic). Un appui bascule. */}
                      <button type="button"
                        onClick={e => { e.stopPropagation(); onEdit({ ...item, statut: draft ? 'rapport' : 'brouillon', _quickSuivi: true }); }}
                        title={draft ? "Brouillon : non publiée dans le rapport — toucher pour l'inclure" : 'Publiée dans le rapport — toucher pour passer en brouillon'}
                        aria-label={draft ? 'Statut : Brouillon' : 'Statut : Rapport'}
                        style={{ flexShrink:0, padding:'3px 9px', borderRadius:10, fontSize:11, fontWeight:700, lineHeight:1.3, cursor:'pointer', fontFamily:'inherit',
                          border:`1px solid ${draft ? '#9CA3AF' : DA.red}`,
                          background: draft ? '#E5E7EB' : DA.redL,
                          color: draft ? '#4B5563' : DA.red }}>
                        {draft ? 'Brouillon' : 'Rapport'}
                      </button>
                      <Badge level={item.urgence}/>
                      <span style={{ display:'flex', alignItems:'center', gap:3 }}>
                        <BadgeSuivi suivi={item.suivi||'rien'} small onClick={e => {
                          e.stopPropagation();
                          const keys = Object.keys(SUIVI);
                          const next = keys[(keys.indexOf(item.suivi||'rien')+1)%keys.length];
                          onEdit({ ...item, suivi: next, _quickSuivi: true });
                        }}/>
                        <span style={{ fontSize:9, color:DA.grayL, fontStyle:'italic' }}>↺</span>
                      </span>
                    </div>
                  </div>

                  {/* Actions : plan de l'observation + suppression (le bouton plan ouvre l'éditeur
                      où l'on assigne/annote le(s) plan(s) PROPRES à cette observation). */}
                  <div style={{ display:'flex', alignItems:'center', gap:6, flexShrink:0 }} onClick={e => e.stopPropagation()}>
                    {/* Dates de suivi : rien tant qu'on ne clique pas (choix Thomas). */}
                    <ObsDatesControl item={item} visitDate={visitDate} size={ICON_BTN} onChange={next => onEdit({ ...next, _quickSuivi: true })}/>
                    <button onClick={e => { e.stopPropagation(); (onOpenItemPlan || onEdit)(item); }}
                      title={(item.plans || []).length ? `Plan de l'observation (${item.plans.length})` : "Ajouter un plan à cette observation"}
                      aria-label="Plan de l'observation"
                      style={{ position:'relative', width: ICON_BTN, height: ICON_BTN, padding:0, cursor:'pointer',
                        color:(item.plans || []).length ? DA.red : DA.grayL,
                        background:(item.plans || []).length ? DA.redL : 'white',
                        border:`1px solid ${(item.plans || []).length ? DA.red : DA.border}`,
                        borderRadius:8, display:'flex', alignItems:'center', justifyContent:'center' }}>
                      <Ic n="map" s={16}/>
                      {(item.plans || []).length > 0 && (
                        <span style={{ position:'absolute', top:-6, right:-6, background:DA.red, color:'white', borderRadius:9, minWidth:16, height:16, padding:'0 4px', fontSize:9, fontWeight:800, display:'flex', alignItems:'center', justifyContent:'center', lineHeight:1 }}>{item.plans.length}</span>
                      )}
                    </button>
                    {confirmDelId === item.id
                      ? <div style={{ display:'flex',alignItems:'center',gap:6 }} onClick={e => e.stopPropagation()}>
                          <button onClick={e => { e.stopPropagation(); onDelete(item.id); setConfirmDelId(null); }} style={{ padding:'8px 12px',background:'#B91C1C',color:'white',border:'none',borderRadius:8,fontSize:13,fontWeight:700,cursor:'pointer' }}>Oui</button>
                          <button onClick={e => { e.stopPropagation(); setConfirmDelId(null); }} style={{ padding:'8px 12px',background:'white',color:'#555',border:'1px solid #E5E5E5',borderRadius:8,fontSize:13,cursor:'pointer' }}>Non</button>
                        </div>
                      : <button onClick={e => { e.stopPropagation(); setConfirmDelId(item.id); }} style={{ color:DA.red, width: ICON_BTN, height: ICON_BTN, padding:0, cursor:'pointer', background:'#FFF0F0', border:'1px solid #FECACA', borderRadius:8, display:'flex', alignItems:'center', justifyContent:'center' }}>
                          <Ic n="del" s={15}/>
                        </button>
                    }
                  </div>
                </div>
                {!isDesktop && (() => { const info = obsDatesInfo(item, visitDate); return info ? <div style={{ marginTop:6, maxWidth:'100%' }}><ObsDatesChip info={info} fontSize={12} wrap/></div> : null; })()}
                {liveDrafts?.[item.id] && typeof liveDrafts[item.id].commentaire === 'string' ? (
                  liveDrafts[item.id].commentaire && (
                    <p style={{ fontSize: isDesktop ? 14 : 13, color: DA.gray, margin: isDesktop ? '8px 0 0' : '6px 0 0', lineHeight:1.55, borderLeft:`3px solid ${liveDrafts[item.id].color}`, paddingLeft:8 }}>{renderMarkup(liveDrafts[item.id].commentaire)}</p>
                  )
                ) : item.commentaire && (
                  <p style={{ fontSize: isDesktop ? 14 : 13, color: draft ? DA.grayL : DA.gray, margin: isDesktop ? '8px 0 0' : '6px 0 0', lineHeight:1.55 }}>{renderMarkup(commentFor(item))}</p>
                )}

                {/* Photos — toujours en dessous du texte (mobile + desktop) */}
                {(() => {
                  const validPhotos = (item.photos || []).filter(ph => ph.data);
                  if (validPhotos.length) {
                    const shown = validPhotos;
                    return (
                      // Grille responsive : tuiles UNIFORMES qui remplissent toute la ligne, quelle
                      // que soit l'orientation → plus de « blanc » à droite avec les photos paysage
                      // (retour Bach). Mobile = 2 colonnes ; desktop = autant de colonnes de ≥150px
                      // que la largeur permet (≥2), sans trou.
                      // Le dépôt (vide de la grille, sous les photos, titre…) est géré par la CARTE
                      // entière ; les vignettes ne font que choisir la position d'insertion.
                      <div style={{ display:'grid', gridTemplateColumns: isDesktop ? 'repeat(auto-fill, minmax(150px, 1fr))' : 'repeat(2, minmax(0, 1fr))', gap: isDesktop ? 10 : 6, marginTop: isDesktop ? 14 : 10, ...(draft ? { filter:'grayscale(1)', opacity:0.6 } : {}) }}>
                        {shown.map((ph, pi) => {
                          // trouver l'index réel dans item.photos (pas dans validPhotos)
                          const realIdx = (item.photos || []).indexOf(ph);
                          const selected = !!photoSel && isPhotoSelected(photoSel, item.id, ph);
                          const multiSel = selected && photoSel.length > 1;
                          const openPhoto = (e) => {
                            // Ctrl (Cmd sur Mac) + clic : ajoute / retire la photo de la sélection.
                            if (onTogglePhotoSel && e && (e.ctrlKey || e.metaKey)) { onTogglePhotoSel(locId, item, ph); return; }
                            if (onAnnotatePhoto) { onAnnotatePhoto(item, realIdx >= 0 ? realIdx : pi); } else { setLightbox({ photos: validPhotos, idx: pi, item }); }
                          };
                          // Glissable dès qu'on peut réordonner OU déplacer entre observations →
                          // la poignée apparaît MÊME sur une photo seule (pour la sortir ailleurs).
                          const canDrag = !!(onReorderPhoto || onMovePhotoAcross);
                          return (
                          <div key={pi}
                            draggable={canDrag}
                            onDragStart={canDrag ? (e => {
                              e.stopPropagation(); clearTimeout(photoLP.current.timer);
                              const payload = { fromLocId: locId, fromItemId: item.id, fromPhotoIdx: realIdx, ...(multiSel && onMoveSelPhotos ? { multi: true } : {}) };
                              photoDragRef.current = payload;
                              setDragSrc({ itemId: item.id, idx: realIdx, multi: !!payload.multi });
                              _photoDragPayload = payload; // partagé entre zones (fallback robuste au drop)
                              // dataTransfer = canal qui survit au passage d'une zone (SortList) à l'autre.
                              try { e.dataTransfer.setData('text/photo', JSON.stringify(payload)); e.dataTransfer.effectAllowed = 'move'; } catch {}
                              window.dispatchEvent(new Event('ai-photo-drag-start')); // révèle les cadres vides
                            }) : undefined}
                            // Survol d'une vignette : moitié gauche = insérer AVANT, moitié droite =
                            // APRÈS (trait rouge). La carte reçoit ensuite le drop.
                            onDragOver={canDrag ? (e => {
                              if (!_photoDragPayload && !e.dataTransfer.types.includes('text/photo')) return;
                              e.preventDefault();
                              const r = e.currentTarget.getBoundingClientRect();
                              e.nativeEvent._aiPhotoTile = true;
                              e.nativeEvent._aiPhotoList = listMarkRef.current;
                              setDrop(item.id, e.clientX < r.left + r.width / 2 ? realIdx : realIdx + 1);
                            }) : undefined}
                            onDragEnd={canDrag ? (() => { photoDragRef.current = null; _photoDragPayload = null; window.dispatchEvent(new Event('ai-photo-drag-end')); }) : undefined}
                            style={{ position:'relative', flexShrink:0,
                              opacity: dragSrc && ((dragSrc.itemId === item.id && dragSrc.idx === realIdx) || (dragSrc.multi && selected)) ? 0.35 : 1 }}>
                            {/* Photo sélectionnée (Ctrl + clic) : contour rouge + coche. */}
                            {selected && (
                              <span aria-hidden="true" style={{ position:'absolute', inset:0, borderRadius: isDesktop ? 10 : 6, boxShadow:`0 0 0 3px ${DA.red}`, background:'rgba(227,5,19,0.12)', zIndex:2, pointerEvents:'none' }}>
                                <span style={{ position:'absolute', top:4, right:4, width:22, height:22, borderRadius:'50%', background:DA.red, color:'white', display:'flex', alignItems:'center', justifyContent:'center', fontSize:13, fontWeight:900 }}>✓</span>
                              </span>
                            )}
                            {/* Trait d'insertion (avant / après cette vignette) */}
                            {photoDrop?.itemId === item.id && (photoDrop.idx === realIdx || (photoDrop.idx === realIdx + 1 && pi === shown.length - 1)) && (
                              <span aria-hidden="true" style={{ position:'absolute', top:-3, bottom:-3, width:4, borderRadius:2, background:DA.red, zIndex:3, pointerEvents:'none',
                                ...(photoDrop.idx === realIdx ? { left: isDesktop ? -7 : -5 } : { right: isDesktop ? -7 : -5 }) }}/>
                            )}
                            <AnnotatedThumb
                              photo={ph}
                              onOpen={openPhoto}
                              startLP={startPhotoLP}
                              endLP={endPhotoLP}
                              lpRef={photoLP}
                              imgStyle={{ width:'100%', aspectRatio:'4 / 3', objectFit:'cover', borderRadius: isDesktop ? 10 : 6, border:`1px solid ${DA.border}`, cursor:'pointer', display:'block', userSelect:'none' }}/>
                            {onDeletePhoto && (
                              confirmDelPhoto?.item === item && confirmDelPhoto?.photoIdx === realIdx ? (
                                <div style={{ position:'absolute', inset:0, background:'rgba(0,0,0,0.45)', borderRadius: isDesktop ? 10 : 6 }}
                                  onClick={e => e.stopPropagation()}/>
                              ) : (
                                <button
                                  onClick={e => { e.stopPropagation(); if (multiSel && onDeleteSelPhotos) { onDeleteSelPhotos(); return; } setConfirmDelPhoto({ item, photoIdx: realIdx }); }}
                                  title={multiSel ? `Supprimer les ${photoSel.length} photos sélectionnées` : 'Supprimer'} aria-label="Supprimer la photo"
                                  style={{ position:'absolute', top:4, left:4, zIndex:3, background:'rgba(0,0,0,0.6)', color:'white', border:'none', borderRadius:'50%', width: isDesktop ? 28 : 30, height: isDesktop ? 28 : 30, display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer', flexShrink:0 }}>
                                  <Ic n="x" s={isDesktop ? 12 : 13}/>
                                </button>
                              )
                            )}
                            {canDrag && (
                              <div title="Glisser pour réordonner ou déplacer vers une autre observation"
                                style={{ position:'absolute', bottom:4, right:4, background:'rgba(0,0,0,0.55)', color:'white', borderRadius:6, width: isDesktop ? 26 : 22, height: isDesktop ? 26 : 22, display:'flex', alignItems:'center', justifyContent:'center', cursor:'grab', flexShrink:0, pointerEvents:'none' }}>
                                <Ic n="srt" s={isDesktop ? 13 : 11}/>
                              </div>
                            )}
                          </div>
                          );
                        })}
                      </div>
                    );
                  }
                  if (!item._photosHydrated && (item.photos||[]).length > 0) return (
                    <div style={{ display:'flex', gap: isDesktop ? 10 : 6, marginTop: isDesktop ? 14 : 10 }}>
                      {(item.photos||[]).slice(0,4).map((_,pi) => (
                        <div key={pi} style={{ height: isDesktop ? 160 : 90, width: isDesktop ? 200 : 120, borderRadius: isDesktop ? 10 : 6, background:'linear-gradient(90deg,#f0f0f0 25%,#e8e8e8 50%,#f0f0f0 75%)', backgroundSize:'200% 100%', animation:'shimmer 1.2s infinite', flexShrink:0 }}/>
                      ))}
                    </div>
                  );
                  // Observation SANS photo : cadre de dépôt révélé PENDANT un glisser de photo
                  // → on peut y déposer une photo venue d'une autre observation (demande Thomas).
                  if (onMovePhotoAcross && photoDragging) {
                    // Le dépôt est géré par la carte entière (voir onDrop de la ligne).
                    const over = photoDrop?.itemId === item.id;
                    return (
                      <div
                        style={{ marginTop: isDesktop ? 14 : 10, border:`2px dashed ${over ? DA.red : '#C9CDD2'}`,
                          background: over ? DA.redL : '#FAFBFC', borderRadius: isDesktop ? 10 : 8,
                          padding: isDesktop ? '18px 12px' : '14px 10px', display:'flex', alignItems:'center', justifyContent:'center',
                          gap:8, color: over ? DA.red : DA.grayL, fontSize:12.5, fontWeight:700, transition:'all 0.1s' }}>
                        <Ic n="img" s={16}/> Déposer la photo ici
                      </div>
                    );
                  }
                  return null;
                })()}


              </div>
            </div>
          );
        })}
      </div>
      {/* Observation d'une autre zone : trait rouge = elle ira à la FIN de cette zone. */}
      {items.length > 0 && obsFrom && obsFrom !== locId && overIdx === items.length && (
        <div aria-hidden="true" style={{ height:3, background:DA.red }}/>
      )}

      {items.length > 0 && (
        <div style={{ display:'flex',borderTop:`1px solid ${DA.border}` }}>
          <button onClick={() => onEdit(null)} style={{ flex:1,display:'flex',alignItems:'center',justifyContent:'center',gap:6,padding:16,fontSize:15,fontWeight:700,color:DA.red,background:DA.white,border:'none',cursor:'pointer' }}>
            <Ic n="plus" s={16}/> Ajouter
          </button>
        </div>
      )}
    </div>

    {/* Action sheet suppression photo */}
    {confirmDelPhoto && (
      <div style={{ position:'fixed', inset:0, zIndex:200, display:'flex', flexDirection:'column', justifyContent:'flex-end' }}
        onClick={() => setConfirmDelPhoto(null)}>
        <div style={{ background:'white', borderRadius:'20px 20px 0 0', padding:'20px 16px 36px', boxShadow:'0 -8px 32px rgba(0,0,0,0.18)' }}
          onClick={e => e.stopPropagation()}>
          <div style={{ width:36, height:4, background:'#DDD', borderRadius:2, margin:'0 auto 18px' }}/>
          <p style={{ textAlign:'center', fontSize:13, color:'#555', margin:'0 0 16px', fontWeight:600 }}>Supprimer cette photo ?</p>
          <div style={{ display:'flex', flexDirection:'column', gap:10 }}>
            <button onClick={e => { e.stopPropagation(); onDeletePhoto(confirmDelPhoto.item, confirmDelPhoto.photoIdx); setConfirmDelPhoto(null); }}
              style={{ width:'100%', padding:'15px', background:'#B91C1C', color:'white', border:'none', borderRadius:12, fontSize:16, fontWeight:800, cursor:'pointer' }}>
              Supprimer
            </button>
            <button onClick={() => setConfirmDelPhoto(null)}
              style={{ width:'100%', padding:'15px', background:'#F5F5F5', color:'#333', border:'none', borderRadius:12, fontSize:16, fontWeight:600, cursor:'pointer' }}>
              Annuler
            </button>
          </div>
        </div>
      </div>
    )}
    </>
  );
}
