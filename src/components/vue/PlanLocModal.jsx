import React, { useState, useRef, useEffect } from 'react';
import { DA } from '../../lib/constants.js';
import { Ic } from '../ui/Icons.jsx';
import { renderPdfPageHQ, renderPdfPages } from '../../lib/pdfUtils.js';
import { fetchPlanData, fetchPlanHdDataUrl } from '../../lib/storage.js';
import Annotator from './Annotator.jsx';
import PdfPagePicker from './PdfPagePicker.jsx';
import { freezeVpNumsForZone } from '../../lib/vpNumbering.js';

export default function PlanLocModal({ loc, planLibrary, onClose, onSave, onDeletePlan, onRenamePlan, onAddToLibrary, items, autoAnnot, annotIdx, vpNumByPath = null, vpBase = 0, onUploadHd = null, placePhotoIdx = null, planFolders = [], onDeletePhoto = null }) {
  // Unified plans list — first = primary (planId/planBg/planAnnotations), rest = extra
  const [plans, setPlans] = useState(() => {
    const result = [];
    const libHas = (id) => !!id && (planLibrary || []).some(p => p.id === id);
    // Ignore les références orphelines (plan supprimé de la bibliothèque) — elles
    // produisent des onglets « Plan » vides ; les écarter ici les retire aussi à l'enregistrement.
    if (loc.planBg || libHas(loc.planId)) {
      result.push({ id: loc.planId || 'main', planId: loc.planId || null, planBg: loc.planBg || null, planData: loc.planData || null, planAnnotations: loc.planAnnotations || null });
    }
    for (const ep of (loc.extraPlans || [])) {
      if (ep.planBg || libHas(ep.planId)) result.push(ep);
    }
    // Fige les numéros Vxx dans les marqueurs (migration) + répare les doublons sur un même
    // plan. Persisté à l'enregistrement → la numérotation devient stable définitivement.
    return freezeVpNumsForZone(result, vpNumByPath, vpBase, loc.id ?? null);
  });
  // Repérage d'une photo qu'on vient de prendre (lib/zonePlacement.js) : annotateur direct, puis
  // enregistrement automatique et retour à l'observation.
  const placing = placePhotoIdx != null;
  const directAnnot = annotIdx != null || placing; // opened from thumbnail click — jump straight to annotator
  const [annotatingIdx, setAnnotatingIdx] = useState(() => {
    if (annotIdx != null) return annotIdx;
    if (placing && plans.length) {
      const counts = plans.map(pl => (pl.planAnnotations?.paths || []).filter(a => a.type === 'viewpoint').length);
      return Math.max(0, counts.indexOf(Math.max(...counts))); // le plan où l'on repère déjà le plus
    }
    if (autoAnnot && (loc.planBg || loc.planId)) return 0;
    return null;
  });
  const [rendering, setRendering] = useState(false);
  const [renderErr, setRenderErr] = useState(null);
  const [editingId, setEditingId] = useState(null);
  const [editingNom, setEditingNom] = useState('');
  const [confirmDelId, setConfirmDelId] = useState(null);
  const [importPdfQueue, setImportPdfQueue] = useState([]); // [{pdf, nom}]
  const [importPdfQueueIdx, setImportPdfQueueIdx] = useState(0);
  const [importPdfQueueResults, setImportPdfQueueResults] = useState([]);
  const [showImportPicker, setShowImportPicker] = useState(false);
  const importFileRef = useRef();
  const planAnnotatorRef = useRef(null); // ref Annotator → getAnnotation() pour la nav entre plans
  const [hqImageData, setHqImageData] = useState(null); // rendu HQ du plan ouvert, swappé en arrière-plan
  // Image du plan récupérée en base quand ni la zone ni la bibliothèque en mémoire ne l'ont
  // (bibliothèque pas encore chargée / plan absent du cache). Sans ça, l'éditeur restait bloqué
  // sur « Chargement du plan… » (bug Malo 16/10 : il a dû supprimer et réattribuer le plan).
  const [fetchedBg, setFetchedBg] = useState({}); // planId → bg

  useEffect(() => {
    if (annotatingIdx === null) return;
    const p = plans[annotatingIdx];
    const planId = p?.planId || null;
    if (!planId || p?.planBg || fetchedBg[planId]) return;
    if (planLibrary?.find(x => x.id === planId)?.bg) return;
    let cancelled = false;
    fetchPlanData(planId).then(r => { if (!cancelled && r?.bg) setFetchedBg(m => ({ ...m, [planId]: r.bg })); });
    return () => { cancelled = true; };
  }, [annotatingIdx, plans, planLibrary]); // eslint-disable-line react-hooks/exhaustive-deps

  // Image HD du plan ouvert — swappée en arrière-plan sur la miniature LQ (affichée instantanément)
  useEffect(() => {
    if (annotatingIdx === null) { setHqImageData(null); return; }
    setHqImageData(null);
    const p = plans[annotatingIdx];
    const planId   = p?.planId || null;
    const libEntry = planId ? planLibrary?.find(x => x.id === planId) : null;
    let cancelled = false;
    (async () => {
      // 1. Image HD déjà en mémoire (plan fraîchement importé)
      if (typeof libEntry?.hd === 'string' && libEntry.hd.startsWith('data:')) {
        setHqImageData(libEntry.hd);
        // PERSISTANCE (retour Thomas « éditeur net, rapport flou ») : on stocke aussitôt cette HD
        // (indexée par planId → insensible au renommage) → le rapport la retrouvera. Best-effort.
        if (planId) onUploadHd?.(planId, libEntry.hd);
        return;
      }
      // 2. Image HD stockée dans Supabase Storage
      if (planId) {
        const durl = await fetchPlanHdDataUrl(planId);
        if (!cancelled && durl) { setHqImageData(durl); return; } // déjà stockée → rien à persister
      }
      // 3. Fallback : rendre depuis le PDF en mémoire si présent (sans planId, ou HD pas encore stockée)
      const pdf = p?.planData || libEntry?.data || null;
      if (!cancelled && typeof pdf === 'string' && pdf.startsWith('data:application/pdf')) {
        try {
          // Extraire le numéro de page depuis le nom du plan (ex: "PDF — Page 3")
          const nomMatch = libEntry?.nom?.match(/[-—]\s*Page\s*(\d+)/i);
          const pageNum = nomMatch ? parseInt(nomMatch[1], 10) : 1;
          const hq = await renderPdfPageHQ(pdf, pageNum);
          if (!cancelled && hq) {
            setHqImageData(hq);
            // On persiste ce rendu HD pour que le rapport ait la MÊME qualité que l'éditeur.
            if (planId) onUploadHd?.(planId, hq);
          }
        } catch { /* LQ reste affiché */ }
      }
    })();
    return () => { cancelled = true; };
  }, [annotatingIdx]); // eslint-disable-line react-hooks/exhaustive-deps

  const zonePhotos = (items || []).flatMap(it => (it.photos || []).filter(ph => ph.data));
  const selectedIds = new Set(plans.map(p => p.planId).filter(Boolean));

  const togglePlan = (pl) => {
    if (selectedIds.has(pl.id)) {
      setPlans(prev => prev.filter(p => p.planId !== pl.id));
    } else {
      setPlans(prev => [...prev, { id: crypto.randomUUID(), planId: pl.id, planBg: pl.bg || null, planData: pl.data || null, planAnnotations: null }]);
    }
  };

  // FAMILLE entière (case de rangement « MAS », « BIOLAB »… — demande Thomas 06/11) : un clic
  // sélectionne tous ses plans ; si tous le sont déjà, un clic les retire tous.
  const toggleFamily = (pls) => {
    const allIn = pls.every(pl => selectedIds.has(pl.id));
    if (allIn) {
      const ids = new Set(pls.map(pl => pl.id));
      setPlans(prev => prev.filter(p => !ids.has(p.planId)));
    } else {
      setPlans(prev => {
        const have = new Set(prev.map(p => p.planId));
        return [...prev, ...pls.filter(pl => !have.has(pl.id))
          .map(pl => ({ id: crypto.randomUUID(), planId: pl.id, planBg: pl.bg || null, planData: pl.data || null, planAnnotations: null }))];
      });
    }
  };

  const handleSave = async (plansArg) => {
    const src = plansArg || plans;
    const resolved = await Promise.all(src.map(async (p) => {
      if (p.planId && !p.planBg) {
        const live = planLibrary?.find(x => x.id === p.planId);
        if (live?.bg) return { ...p, planBg: live.bg, planData: live.data || null };
        const fetched = await fetchPlanData(p.planId);
        // fetched.data = chemin Storage de l'image HD (pas un PDF) → ne pas l'utiliser comme planData
        if (fetched) return { ...p, planBg: fetched.bg, planData: null };
      }
      return p;
    }));
    const [first, ...rest] = resolved;
    onSave({
      planId: first?.planId || null,
      planBg: first?.planBg || null,
      planData: first?.planData || null,
      planAnnotations: first?.planAnnotations || null,
      extraPlans: rest,
    });
    onClose();
  };

  if (annotatingIdx !== null) {
    const p = plans[annotatingIdx];
    const libEntry = p?.planId ? planLibrary?.find(x => x.id === p.planId) : null;
    const libNom = libEntry?.nom;
    // R2 : numéros déjà attribués aux photos de la zone sur les AUTRES plans → la même photo
    // posée sur ce plan reprend son numéro. sessionVpBase = max global + numéros figés de la
    // session → un nouveau marqueur ne réutilise jamais un numéro existant.
    const photoVpNums = new Map();
    let sessionVpBase = vpBase;
    plans.forEach((pl, i) => {
      for (const a of (pl.planAnnotations?.paths || [])) {
        if (a.type !== 'viewpoint' || a.vpNum == null) continue;
        sessionVpBase = Math.max(sessionVpBase, a.vpNum);
        if (i !== annotatingIdx && a.photoIdx != null && (a.originLocId == null || a.originLocId === loc.id) && !photoVpNums.has(a.photoIdx)) {
          photoVpNums.set(a.photoIdx, a.vpNum);
        }
      }
    });
    // Navigation entre les plans de la zone (flèches + touches ←/→), avec sauvegarde
    // automatique des annotations en cours via getAnnotation().
    const goToPlan = (newIdx) => {
      if (newIdx < 0 || newIdx >= plans.length || newIdx === annotatingIdx) return;
      const a = planAnnotatorRef.current?.getAnnotation?.();
      if (a) setPlans(prev => prev.map((x, i) => i === annotatingIdx ? { ...x, planAnnotations: { paths: a.paths, exported: a.annotated } } : x));
      setAnnotatingIdx(newIdx);
    };
    return (
      <Annotator
        ref={planAnnotatorRef}
        bgImage={p?.planBg || libEntry?.bg || (p?.planId && fetchedBg[p.planId]) || hqImageData || null}
        hqImage={hqImageData}
        savedPaths={p?.planAnnotations?.paths || []}
        photos={zonePhotos}
        onDeletePhoto={onDeletePhoto}
        placePhotoIdx={placePhotoIdx}
        locId={loc?.id ?? null}
        photoVpNums={photoVpNums}
        exportSizeMultiplier={2}
        vpNumByPath={vpNumByPath}
        vpBase={sessionVpBase}
        title={libNom ? `${loc.nom} — ${libNom}` : loc.nom}
        onPrev={annotatingIdx > 0 ? () => goToPlan(annotatingIdx - 1) : null}
        onNext={annotatingIdx < plans.length - 1 ? () => goToPlan(annotatingIdx + 1) : null}
        photoPosition={plans.length > 1 ? `Plan ${annotatingIdx + 1} / ${plans.length}` : null}
        onSave={(paths, exported) => {
          const newPlans = plans.map((x, i) => i === annotatingIdx ? { ...x, planAnnotations: { paths, exported } } : x);
          setPlans(newPlans);
          if (directAnnot) {
            handleSave(newPlans); // auto-save & close when opened directly from thumbnail
          } else {
            setAnnotatingIdx(null);
          }
        }}
        onClose={() => directAnnot ? onClose() : setAnnotatingIdx(null)}
      />
    );
  }

  const handleImportFile = e => {
    const files = Array.from(e.target.files);
    if (!files.length) return;
    e.target.value = '';
    setRenderErr(null);
    const pdfs = [], images = [], bad = [];
    for (const f of files) {
      if (f.size > 20 * 1024 * 1024) { bad.push(f.name); continue; }
      if (f.type === 'application/pdf') pdfs.push(f);
      else if (f.type.startsWith('image/')) images.push(f);
      else bad.push(f.name);
    }
    if (bad.length) setRenderErr(`Ignoré(s) — trop volumineux ou format non supporté : ${bad.join(', ')}`);
    images.forEach(f => {
      const nom = f.name.replace(/\.[^.]+$/, '');
      const r = new FileReader();
      r.onload = ev => {
        const newPlan = { id: crypto.randomUUID(), nom, bg: ev.target.result, data: null };
        if (onAddToLibrary) onAddToLibrary([newPlan]);
        setPlans(prev => [...prev, { id: crypto.randomUUID(), planId: newPlan.id, planBg: newPlan.bg, planData: null, planAnnotations: null }]);
      };
      r.readAsDataURL(f);
    });
    if (pdfs.length > 0) {
      Promise.all(pdfs.map(f => new Promise(res => {
        const nom = f.name.replace(/\.[^.]+$/, '');
        const r = new FileReader();
        r.onload = ev => res({ pdf: ev.target.result, nom });
        r.readAsDataURL(f);
      }))).then(queue => {
        setImportPdfQueue(queue);
        setImportPdfQueueIdx(0);
        setImportPdfQueueResults([]);
        setShowImportPicker(true);
      });
    }
  };

  const handleImportPagesSelected = async selectedNums => {
    const { pdf: pdfData, nom: baseName } = importPdfQueue[importPdfQueueIdx];
    setShowImportPicker(false);
    setRendering(true);
    setRenderErr(null);
    const newResults = [];
    try {
      // Parse le PDF UNE seule fois par qualité (au lieu d'un getDocument par page et par
      // qualité → 2×N parses). Rendu concurrent interne. Gros gain à l'import multi-pages.
      const bgPages = await renderPdfPages(pdfData, selectedNums, { maxWidth: 2400, quality: 0.9 });
      // maxWidth 3600 (au lieu de 4500) : le HD stocké doit rester décodable sur MOBILE
      // (iOS ne décode pas une image > ~16 Mpx → HD « ne charge pas » sur téléphone, retour
      // Thomas). 3600 px reste très net et passe sur tous les appareils.
      const hdPages = await renderPdfPages(pdfData, selectedNums, { maxScale: 8, maxWidth: 3600, quality: 0.85 });
      const bgByNum = new Map(bgPages.map(p => [p.num, p.img]));
      const hdByNum = new Map(hdPages.map(p => [p.num, p.img]));
      for (const pageNum of selectedNums) {
        const img = bgByNum.get(pageNum);
        if (!img) continue;
        const nom = selectedNums.length === 1 ? baseName : `${baseName} — Page ${pageNum}`;
        newResults.push({ id: crypto.randomUUID(), nom, bg: img, data: pdfData, hd: hdByNum.get(pageNum) || null });
      }
    } catch (e) {
      setRenderErr('Erreur rendu PDF : ' + e.message);
    }
    setRendering(false);
    const allResults = [...importPdfQueueResults, ...newResults];
    const nextIdx = importPdfQueueIdx + 1;
    if (nextIdx < importPdfQueue.length) {
      setImportPdfQueueResults(allResults);
      setImportPdfQueueIdx(nextIdx);
      setShowImportPicker(true);
    } else {
      if (allResults.length > 0) {
        if (onAddToLibrary) onAddToLibrary(allResults);
        setPlans(prev => [
          ...prev,
          ...allResults.map(pl => ({ id: crypto.randomUUID(), planId: pl.id, planBg: pl.bg, planData: pl.data, planAnnotations: null })),
        ]);
      } else setRenderErr("Aucune page n'a pu être rendue.");
      setImportPdfQueue([]);
      setImportPdfQueueIdx(0);
      setImportPdfQueueResults([]);
    }
  };

  if (showImportPicker && importPdfQueue.length > 0) return (
    <PdfPagePicker
      pdfData={importPdfQueue[importPdfQueueIdx].pdf}
      label={importPdfQueue.length > 1 ? `${importPdfQueue[importPdfQueueIdx].nom} (${importPdfQueueIdx + 1}/${importPdfQueue.length})` : importPdfQueue[importPdfQueueIdx].nom}
      onSelectMany={handleImportPagesSelected}
      onClose={() => {
        setShowImportPicker(false);
        if (importPdfQueueResults.length > 0) {
          if (onAddToLibrary) onAddToLibrary(importPdfQueueResults);
          setPlans(prev => [
            ...prev,
            ...importPdfQueueResults.map(pl => ({ id: crypto.randomUUID(), planId: pl.id, planBg: pl.bg, planData: pl.data, planAnnotations: null })),
          ]);
        }
        setImportPdfQueue([]);
        setImportPdfQueueIdx(0);
        setImportPdfQueueResults([]);
      }}
    />
  );

  return (
    <div className="modal-overlay">
      <div className="modal-sheet-flex">
        <div style={{ padding:'16px 18px 12px', borderBottom:`1px solid ${DA.border}`, flexShrink:0 }}>
          <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between' }}>
            <div>
              <p style={{ fontWeight:700, fontSize:14, color:DA.black, margin:0 }}>Plan — {loc.nom}</p>
              <p style={{ fontSize:11, color:DA.gray, margin:'3px 0 0' }}>
                {planLibrary?.length > 0
                  ? `${planLibrary.length} plan${planLibrary.length>1?'s':''} disponible${planLibrary.length>1?'s':''} · ${plans.length} sélectionné${plans.length>1?'s':''}`
                  : 'Bibliothèque vide — importez un plan via le bouton ci-dessous'}
              </p>
            </div>
            <button onClick={onClose} style={{ background:'none', border:'none', cursor:'pointer', color:DA.grayL }}><Ic n="x" s={20}/></button>
          </div>
        </div>

        <div style={{ flex:1, overflowY:'auto', padding:14 }}>
          {renderErr && <div style={{ background:'#FFF0F0', border:'1px solid #FCA5A5', borderRadius:8, padding:'10px 12px', marginBottom:12, fontSize:12, color:'#B91C1C' }}>⚠️ {renderErr}</div>}
          {rendering && (
            <div style={{ display:'flex', alignItems:'center', gap:8, padding:'16px 0', color:DA.gray, justifyContent:'center' }}>
              <Ic n="spn" s={20}/><span>Rendu en cours…</span>
            </div>
          )}

          {planLibrary?.length === 0 && (
            <div style={{ background:'#FFFBEB', border:'1px solid #FCD34D', borderRadius:10, padding:'12px 14px', marginBottom:14 }}>
              <p style={{ fontSize:12, fontWeight:600, color:'#92400E', margin:'0 0 4px' }}>📋 Bibliothèque vide</p>
              <p style={{ fontSize:11, color:'#92400E', margin:0 }}>Utilisez le bouton ci-dessous pour importer un plan PDF ou image directement.</p>
            </div>
          )}

          {planLibrary?.length > 0 && (
            <div style={{ marginBottom:8 }}>
              <p style={{ fontSize:11, fontWeight:700, color:DA.gray, textTransform:'uppercase', letterSpacing:0.5, margin:'0 0 10px', display:'flex', alignItems:'center', gap:6 }}>
                <Ic n="lib" s={12}/> Bibliothèque — sélectionnez un ou plusieurs plans
              </p>
              <div style={{ display:'flex', flexDirection:'column', gap:14 }}>
                {(() => {
                  // SÉPARÉ PAR PDF d'origine avec un TITRE par document (demande Thomas) :
                  // regroupement par nom de base (« NomDuPdf — Page N »), pages triées.
                  // Puis PAR FAMILLE (cases de rangement de la bibliothèque) : chaque famille a son
                  // en-tête « Tout sélectionner » ; les PDF non rangés suivent, comme avant.
                  const RE = /\s*—\s*Page\s*(\d+)\s*$/i;
                  const map = new Map();
                  for (const pl of planLibrary) {
                    const m = String(pl.nom || '').match(RE);
                    const base = m ? pl.nom.replace(RE, '').trim() : (pl.nom || 'Document');
                    if (!map.has(base)) map.set(base, []);
                    map.get(base).push({ pl, page: m ? parseInt(m[1], 10) : 0 });
                  }
                  const renderDoc = ([base, entries]) => (
                    <div key={base}>
                      {/* Titre du document : inutile quand il ne répète que le nom de l'unique plan. */}
                      {(entries.length > 1 || entries[0]?.pl?.nom !== base) && (
                      <p style={{ fontSize:12, fontWeight:800, color:DA.black, margin:'0 2px 6px', display:'flex', alignItems:'center', gap:6 }}>
                        <span style={{ flexShrink:0 }}>📄</span>
                        <span style={{ flex:1, minWidth:0, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{base}</span>
                        {entries.length > 1 && <span style={{ flexShrink:0, color:DA.grayL, fontWeight:600 }}>· {entries.length} pages</span>}
                      </p>)}
                      <div style={{ display:'flex', flexDirection:'column', gap:8 }}>
                        {entries.sort((a, b) => a.page - b.page).map(({ pl }) => {
                  const sel = selectedIds.has(pl.id);
                  const selIdx = plans.findIndex(p => p.planId === pl.id);
                  const annot = selIdx >= 0 ? plans[selIdx].planAnnotations : null;
                  const annotCount = annot?.paths?.length || 0;
                  return (
                    <div key={pl.id} style={{ display:'flex', alignItems:'center', gap:8, borderRadius:12, border:`2.5px solid ${sel ? DA.red : DA.border}`, background: sel ? DA.redL : 'white', transition:'all 0.15s', overflow:'hidden' }}>
                      {/* Clic zone = toggle sélection */}
                      <button onClick={() => togglePlan(pl)}
                        style={{ flex:1, display:'flex', alignItems:'center', gap:12, padding:'10px 14px', background:'none', border:'none', cursor:'pointer', textAlign:'left', minWidth:0 }}>
                        {pl.bg
                          ? <img src={annot?.exported || pl.bg} alt="" style={{ width:58, height:40, objectFit:'cover', borderRadius:6, border:`1px solid ${DA.border}`, flexShrink:0 }}/>
                          : <div style={{ width:58, height:40, borderRadius:6, background:DA.grayXL, flexShrink:0, display:'flex', alignItems:'center', justifyContent:'center' }}><Ic n="map" s={16}/></div>
                        }
                        <div style={{ flex:1, minWidth:0 }}>
                          {editingId === pl.id ? (
                            <input autoFocus value={editingNom}
                              onChange={e => setEditingNom(e.target.value)}
                              onClick={e => e.stopPropagation()}
                              onBlur={() => { if (editingNom.trim() && onRenamePlan) onRenamePlan(pl.id, editingNom.trim()); setEditingId(null); }}
                              onKeyDown={e => { e.stopPropagation(); if (e.key==='Enter') { if (editingNom.trim() && onRenamePlan) onRenamePlan(pl.id, editingNom.trim()); setEditingId(null); } if (e.key==='Escape') setEditingId(null); }}
                              style={{ width:'100%', fontSize:13, fontWeight:700, border:`1px solid ${DA.red}`, borderRadius:5, padding:'2px 6px', outline:'none', boxSizing:'border-box' }}/>
                          ) : (
                            <p style={{ fontWeight:700, fontSize:13, color: sel ? DA.red : DA.black, margin:0, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{pl.nom}</p>
                          )}
                          {sel && annotCount > 0
                            ? <p style={{ fontSize:10, color:DA.red, fontWeight:600, margin:'2px 0 0' }}>{annotCount} annotation{annotCount>1?'s':''}</p>
                            : <p style={{ fontSize:10, color:DA.grayL, margin:'2px 0 0' }}>{pl.data ? 'PDF' : 'Image'}{sel ? ' · non annoté' : ''}</p>
                          }
                        </div>
                        {sel && <div style={{ color:DA.red, flexShrink:0 }}><Ic n="chk" s={18}/></div>}
                      </button>

                      {/* Annoter — visible seulement si sélectionné */}
                      {sel && (
                        <button onClick={e => { e.stopPropagation(); setAnnotatingIdx(selIdx); }}
                          style={{ padding:'8px 10px', background: annotCount > 0 ? DA.red : DA.black, color:'white', border:'none', cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center', alignSelf:'stretch' }}>
                          <Ic n="pen" s={14}/>
                        </button>
                      )}

                      {/* Renommer / supprimer */}
                      <div style={{ display:'flex', gap:2, paddingRight: sel ? 0 : 8, flexShrink:0 }} onClick={e => e.stopPropagation()}>
                        {!sel && onRenamePlan && (
                          <button onClick={() => { setEditingId(pl.id); setEditingNom(pl.nom); setConfirmDelId(null); }}
                            style={{ padding:'5px 7px', color:'#ccc', background:'none', border:'none', cursor:'pointer', borderRadius:6 }}
                            onMouseEnter={e => e.currentTarget.style.color=DA.black} onMouseLeave={e => e.currentTarget.style.color='#ccc'}>
                            <Ic n="pen" s={13}/>
                          </button>
                        )}
                        {!sel && onDeletePlan && (confirmDelId === pl.id ? (
                          <>
                            <button onClick={() => { onDeletePlan(pl.id); setConfirmDelId(null); }}
                              style={{ padding:'4px 8px', background:'#B91C1C', color:'white', border:'none', borderRadius:5, fontSize:11, fontWeight:700, cursor:'pointer' }}>Oui</button>
                            <button onClick={() => setConfirmDelId(null)}
                              style={{ padding:'4px 6px', background:'white', color:'#555', border:'1px solid #E5E5E5', borderRadius:5, fontSize:11, cursor:'pointer' }}>Non</button>
                          </>
                        ) : (
                          <button onClick={() => setConfirmDelId(pl.id)}
                            style={{ padding:'5px 7px', color:'#ccc', background:'none', border:'none', cursor:'pointer', borderRadius:6 }}
                            onMouseEnter={e => e.currentTarget.style.color=DA.red} onMouseLeave={e => e.currentTarget.style.color='#ccc'}>
                            <Ic n="del" s={13}/>
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })}
                      </div>
                    </div>
                  );
                  const docs = [...map.entries()];
                  const families = (planFolders || [])
                    .map(f => ({ f, docs: (f.bases || []).map(b => docs.find(d => d[0] === b)).filter(Boolean) }))
                    .filter(x => x.docs.length);
                  const filed = new Set(families.flatMap(x => x.docs.map(d => d[0])));
                  const loose = docs.filter(d => !filed.has(d[0]));
                  return [
                    ...families.map(({ f, docs: fd }) => {
                      const pls = fd.flatMap(([, es]) => es.map(e => e.pl));
                      const n = pls.filter(pl => selectedIds.has(pl.id)).length;
                      const all = n === pls.length;
                      return (
                        <div key={`f|${f.id}`} style={{ border:`1.5px solid ${n ? DA.red : DA.border}`, borderRadius:14, padding:'10px 10px 12px', background: n ? '#FFFAFA' : DA.grayXL }}>
                          <div style={{ display:'flex', alignItems:'center', gap:8, margin:'0 2px 10px' }}>
                            <span style={{ flex:1, minWidth:0, fontSize:13, fontWeight:800, color:DA.red, textTransform:'uppercase', letterSpacing:0.4, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>
                              {f.nom || 'Famille'} <span style={{ color:DA.grayL, fontWeight:600, textTransform:'none', letterSpacing:0 }}>· {pls.length} plan{pls.length > 1 ? 's' : ''}{n && !all ? ` · ${n} choisi${n > 1 ? 's' : ''}` : ''}</span>
                            </span>
                            <button onClick={() => toggleFamily(pls)}
                              style={{ flexShrink:0, padding:'6px 11px', borderRadius:8, fontSize:12, fontWeight:800, cursor:'pointer', whiteSpace:'nowrap',
                                border:`1.5px solid ${all ? DA.border : DA.red}`, background:'white', color: all ? DA.gray : DA.red, display:'flex', alignItems:'center', gap:5 }}>
                              {all ? 'Tout retirer' : <><Ic n="chk" s={13}/> Tout sélectionner</>}
                            </button>
                          </div>
                          <div style={{ display:'flex', flexDirection:'column', gap:8 }}>{fd.map(renderDoc)}</div>
                        </div>
                      );
                    }),
                    ...loose.map(renderDoc),
                  ];
                })()}
              </div>
            </div>
          )}
        </div>

        <div style={{ padding:'12px 14px 20px', borderTop:`1px solid ${DA.border}`, flexShrink:0, display:'flex', flexDirection:'column', gap:8 }}>
          <button onClick={() => importFileRef.current.click()} disabled={rendering}
            style={{ width:'100%', background: rendering ? DA.grayL : DA.black, color:'white', border:'none', borderRadius:12, padding:12, fontSize:13, fontWeight:700, cursor: rendering ? 'default' : 'pointer', display:'flex', alignItems:'center', justifyContent:'center', gap:6 }}>
            <Ic n="plus" s={15}/> Importer un nouveau plan (PDF, JPG, PNG)
          </button>
          <input ref={importFileRef} type="file" accept="image/*,application/pdf" multiple style={{ display:'none' }} onChange={handleImportFile}/>
          <div style={{ display:'flex', gap:8 }}>
            {plans.length > 0 && (
              <button onClick={() => setPlans([])}
                style={{ padding:'12px 16px', background:'white', color:DA.red, border:'1px solid #FCA5A5', borderRadius:12, fontSize:12, fontWeight:600, cursor:'pointer' }}>
                <Ic n="del" s={14}/>
              </button>
            )}
            <button onClick={() => handleSave()}
              style={{ flex:1, background: plans.length > 0 ? DA.red : DA.black, color:'white', border:'none', borderRadius:12, padding:12, fontSize:13, fontWeight:700, cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center', gap:6 }}>
              <Ic n="chk" s={15}/> Terminer
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
