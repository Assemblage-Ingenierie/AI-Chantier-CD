import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
const isDesktop = typeof window !== 'undefined' && window.innerWidth >= 900;
// Bouton micro masqué sur PC (demande Thomas 05/11 : la dictée ne sert que sur mobile). « PC » =
// grand écran SANS écran tactile : une tablette en paysage (iPad ≥ 900 px) ou un PC tactile le gardent.
// Bouton micro rouge (dictée de l'app) — retour Thomas 10/11 : CACHÉ sur téléphone / tablette
// (on dicte avec le micro du CLAVIER, plus fiable) ; le code de la dictée est conservé.
// Pour le réafficher sur mobile : SHOW_MIC_ON_MOBILE = true.
const SHOW_MIC_ON_MOBILE = false;
const _isMobileDevice = typeof window !== 'undefined' && (!isDesktop || platformOf().isMobile);
const hideMic = (_isMobileDevice && !SHOW_MIC_ON_MOBILE)
  || (isDesktop && typeof window !== 'undefined' && !window.matchMedia?.('(any-pointer: coarse)')?.matches);
import { DA, URGENCE, SUIVI } from '../../lib/constants.js';
import { logEvent } from '../../lib/logger.js';
import { Ic } from '../ui/Icons.jsx';
import { callAIProxy, getAIProvider } from '../../lib/aiProxy.js';
import Annotator from './Annotator.jsx';
import RichTextArea, { htmlToPlain } from '../ui/RichTextArea.jsx';
import { diffChunks, applyFixesAtPositions } from '../../lib/applyTextFixes.js';
import { buildRewriteSegments, composeRewrite, applyRewriteToHtml, numberLines, parseNumbered } from '../../lib/rewriteDiff.js';
import RewritePanel from './RewritePanel.jsx';
import { chunkForCorrection, mapLimit } from '../../lib/spellChunks.js';
import { useEditLock } from '../../lib/editLock.js';
import { uploadToDrive, getAffaireNum } from '../../lib/driveUpload.js';
import { enqueuePhotoUpload, getQueuedUploadPath } from '../../lib/photoUploadQueue.js';
import { setPhotoAnnotPref, setPhotoPref } from '../../lib/photoPrefs.js';
import { rotatePhoto } from '../../lib/photoRotate.js';
import { getPhotoQualityParams } from '../../lib/uiPrefs.js';
import { uploadCommentImage, signCommentPaths, resolveCommentHtml } from '../../lib/storage.js';
import { mergePrefix } from '../../lib/zoneMerge.js';
import { photoKey } from '../../lib/photoMerge.js';
import ThumbImg from '../ui/ThumbImg.jsx';
import { photoShownSrc } from '../../lib/photoSrc.js';
import { todayIso, durationFr } from '../../lib/obsDates.js';
import { broadcastDraft, broadcastDraftEnd, subscribeDrafts, colorFor, firstName, sendLive, onLive, getMyName } from '../../lib/presence.js';
import { createLiveSession, stripSrc, restoreSrc, srcMapOf, mapOffset, htmlToTextOffset, textToHtmlIndex } from '../../lib/liveText.js';
import CameraCapture from './CameraCapture.jsx';
import { autoCopyToPhone, requestOrientationAccess, platformOf } from '../../lib/deviceCamera.js';
import { getPlaceAfterPhoto, getGalleryCopy, getUseAppCamera, setUseAppCamera, markReopenCamera, consumeReopenCamera } from '../../lib/cameraPrefs.js';
import { parseLooseJson } from '../../lib/aiJson.js';
import { mergeDictation, capitalizeAfter } from '../../lib/dictation.js';
import { currentEngine, startAiDictation, markBrowserDictationBroken, isEngineFailure, canRecordAudio } from '../../lib/aiDictation.js';

const DRAFT_KEY = (id) => `chantierai_draft_${id || 'new'}`;
// Brouillon d'une NOUVELLE observation (clé partagée « new ») : repris seulement s'il est récent et
// du même projet. Retour Thomas 10/11 : « quand je crée une observation, ça met automatiquement
// Dorure » — un vieux brouillon jamais effacé ressortait dans chaque nouvelle observation.
const NEW_DRAFT_MAX_AGE_MS = 24 * 3600 * 1000;
// INCIDENT 24/11 (Thomas : « j'avais fait plein de modifs avec Améliorer avec l'IA, rien n'a été
// gardé ») : le brouillon d'une observation EXISTANTE (fermée sans enregistrer) restait sur
// l'appareil sans limite et était remis PAR-DESSUS le texte enregistré à la réouverture — même si
// ce texte avait été amélioré entre-temps ailleurs (autre appareil, lien Costar…) → les
// améliorations étaient écrasées par l'ancien brouillon. Désormais le brouillon retient le texte
// enregistré au moment où il a été commencé (_base) : il n'est proposé QUE si ce texte n'a pas changé
// depuis. Ancien format (sans _base) : seulement s'il a moins de 24 h. Identique au texte → rien.
const EXISTING_DRAFT_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
export function readDraft(id, projetId, item = null) {
  try {
    const raw = localStorage.getItem(DRAFT_KEY(id));
    if (!raw) return null;
    const d = JSON.parse(raw);
    const drop = () => { localStorage.removeItem(DRAFT_KEY(id)); return null; };
    if (!id) {
      // Ancien format (sans date) ou trop vieux / autre projet → abandonné et effacé.
      const stale = !d?._ts || Date.now() - d._ts > NEW_DRAFT_MAX_AGE_MS || (d._projet && projetId && d._projet !== projetId);
      if (stale) return drop();
    } else if (item) {
      const cur = { titre: item.titre || '', commentaire: item.commentaire || '' };
      if (d?._base) {
        // Le texte enregistré a changé depuis le début de ce brouillon → brouillon périmé.
        if ((d._base.titre || '') !== cur.titre || (d._base.commentaire || '') !== cur.commentaire) return drop();
      } else if (!d?._ts || Date.now() - d._ts > NEW_DRAFT_MAX_AGE_MS) return drop();
      if (d?._ts && Date.now() - d._ts > EXISTING_DRAFT_MAX_AGE_MS) return drop();
      // Rien de différent du texte enregistré → pas de « brouillon restauré ».
      if ((d.titre || '') === cur.titre && (d.commentaire || '') === cur.commentaire) return drop();
    }
    if (!(d?.titre || d?.commentaire)) return null;
    // eslint-disable-next-line no-unused-vars
    const { _ts, _projet, _base, ...fields } = d;
    return fields;
  } catch { return null; }
}

// Dictée : la fusion anti-doublons (ancien stripLeadingOverlap) vit dans lib/dictation.js (testée).

// Remplace le passage `del` (extrait copié depuis le texte BRUT) par `add` dans un commentaire
// HTML riche. L'ancienne version cherchait `del` DANS CHAQUE segment texte isolément → dès que
// l'extrait chevauchait une balise (<div>, <br>, image inline…), il n'était retrouvé nulle part
// et le texte restait INCHANGÉ (bug « la reformulation ne change plus mon texte »).
// Nouvelle version : matching TOLÉRANT aux frontières de balises via le DOM. On concatène les
// nœuds texte, on compare EN IGNORANT les espaces (les sauts de ligne de l'extrait viennent des
// balises, absents des nœuds ; &nbsp; varie), puis on remplace la plage exacte sur les nœuds.
// Affiché quand l'IA ne propose aucune reformulation (seulement des points « à vérifier ») —
// avant, rien ne le disait (retour Thomas 24/11 : « ça n'améliore plus ? »).
const NO_REWRITE_MSG = 'Aucune reformulation proposée : texte jugé déjà clair ✓';

function patchHtmlText(html, del, add) {
  if (!del) return html;
  let doc;
  try { doc = new DOMParser().parseFromString(html || '', 'text/html'); }
  catch { return html; }
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let flat = '';
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    nodes.push({ node: n, start: flat.length, len: n.nodeValue.length });
    flat += n.nodeValue;
  }
  // Projection SANS espaces + table de correspondance vers les positions dans `flat`.
  let compact = ''; const map = [];
  for (let i = 0; i < flat.length; i++) {
    if (/\s/.test(flat[i])) continue;
    compact += flat[i]; map.push(i);
  }
  // Normalise les apostrophes/guillemets typographiques (1:1 → `map` reste aligné) : un extrait IA
  // avec apostrophe droite retrouve le texte avec apostrophe courbe (sinon « introuvable » → rien).
  const _q = (s) => s.replace(/[‘’‛′]/g, "'").replace(/[“”″]/g, '"');
  compact = _q(compact);
  const needle = _q(del.replace(/\s+/g, ''));
  if (!needle) return html;
  const ci = compact.indexOf(needle);
  if (ci < 0) return html; // extrait introuvable → on ne touche à rien (sûr)
  const flatStart = map[ci];
  const flatEnd = map[ci + needle.length - 1] + 1; // borne exclusive
  // Édition des nœuds texte sur [flatStart, flatEnd) : insérer `add` au début, vider le reste.
  let firstDone = false;
  for (const it of nodes) {
    const nStart = it.start, nEnd = it.start + it.len;
    const oStart = Math.max(nStart, flatStart), oEnd = Math.min(nEnd, flatEnd);
    if (oStart >= oEnd) continue; // pas de chevauchement
    const t = it.node.nodeValue;
    const before = t.slice(0, oStart - nStart);
    const after = t.slice(oEnd - nStart);
    if (!firstDone) {
      firstDone = true;
      const parent = it.node.parentNode;
      if (!parent) return html;
      const frag = doc.createDocumentFragment();
      if (before) frag.appendChild(doc.createTextNode(before));
      String(add).split('\n').forEach((line, i) => {
        if (i > 0) frag.appendChild(doc.createElement('br'));
        if (line) frag.appendChild(doc.createTextNode(line));
      });
      if (after) frag.appendChild(doc.createTextNode(after));
      parent.replaceChild(frag, it.node);
    } else {
      it.node.nodeValue = after; // nœuds suivants dans la plage : on ne garde que la fin
    }
  }
  return doc.body.innerHTML;
}

// Insère `add` (texte) JUSTE APRÈS l'extrait `anchor` dans le commentaire HTML (nouvelle ligne).
// Réutilise patchHtmlText (matching tolérant aux balises). Si pas d'ancre trouvée → ajoute en fin.
function insertAfterHtml(html, anchor, add) {
  const clean = String(add || '').trim();
  if (!clean) return html;
  if (anchor) {
    const patched = patchHtmlText(html, anchor, `${anchor}\n${clean}`);
    if (patched !== html) return patched; // ancre trouvée → inséré au bon endroit
  }
  const esc = clean.replace(/[<>&]/g, s => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[s]));
  const sep = (html && html.trim()) ? '<div><br></div>' : '';
  return `${html || ''}${sep}<div>${esc}</div>`;
}

// Normalisation pour RETROUVER un extrait IA dans le texte même quand le modèle a « lissé » les
// apostrophes (courbes ' vs droites ') ou les espaces (doubles espaces fréquents au clavier
// téléphone). Sans ça, une suggestion parfaitement valide était JETÉE en silence (retour Thomas :
// « ça propose trop peu / ça corrige quasi rien »).
const _normMatch = (s) => String(s || '')
  .replace(/[‘’‛′]/g, "'")
  .replace(/[“”″]/g, '"')
  .replace(/\s+/g, ' ')
  .trim();


// Photo (data URL ou URL signée Supabase) → bloc image base64 pour l'API vision. Redimensionne
// à 800px, ré-encode en JPEG (léger + évite le taint canvas cross-origin). Renvoie null si échec.
async function photoToImageBlock(url) {
  try {
    let base = url;
    if (!url.startsWith('data:')) {
      const resp = await fetch(url); if (!resp.ok) return null;
      const blob = await resp.blob();
      base = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob); });
    }
    const dataUrl = await new Promise((res) => {
      const img = new window.Image();
      img.onload = () => {
        const MAX = 800, scale = Math.min(1, MAX / Math.max(img.naturalWidth, img.naturalHeight));
        const cv = document.createElement('canvas');
        cv.width = Math.round(img.naturalWidth * scale); cv.height = Math.round(img.naturalHeight * scale);
        cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
        try { res(cv.toDataURL('image/jpeg', 0.75)); } catch { res(null); }
      };
      img.onerror = () => res(null); // échec décodage → on SAUTE cette photo (ne pas casser l'appel entier)
      img.src = base;
    });
    // Uniquement des JPEG/PNG/WebP valides pour l'API vision : un format non supporté (HEIC…)
    // ou un échec de ré-encodage → on saute la photo (return null) plutôt que faire échouer la requête.
    if (typeof dataUrl !== 'string' || !/^data:image\/(jpeg|png|webp);base64,/.test(dataUrl)) return null;
    const [hdr, b64] = dataUrl.split(',');
    const mt = hdr.match(/data:([^;]+)/)?.[1] || 'image/jpeg';
    return { type: 'image', source: { type: 'base64', media_type: mt, data: b64 } };
  } catch { return null; }
}

// ── Périmètre STRUCTURE partagé par les deux prompts (BET structure — demande Thomas :
//    zéro bruit sécurité/EHS/autres corps d'état, 100% structure). ─────────────────────────
const SCOPE_STRUCTURE = `PÉRIMÈTRE STRICT — STRUCTURE SEULEMENT : béton armé, coffrage, ferraillage (sections, recouvrements, enrobage), fondations, reprises de bétonnage, fissuration structurelle, étaiement, descentes de charges, réservations, appuis, joints, scellements, aciers en attente, planéité/verticalité des ouvrages porteurs. N'ÉMETS JAMAIS de remarque sur la sécurité chantier / EHS, l'organisation, la propreté, ni les autres corps d'état (plomberie, élec, cloisons, finitions…). Si un point n'apporte pas de valeur STRUCTURE claire, ne le mentionne pas.`;

// Cas « texte présent » — analyse TEXTE (rapide, sans photos) : corrige + reformule + propose des
// AJOUTS/points de vigilance déduits du texte. Les points de vigilance issus des PHOTOS sont
// produits en plus, séparément (PROMPT_VIGILANCE), uniquement sur Claude / Gemini Pro.
const PROMPT_AMELIORER = `Tu es un INGÉNIEUR STRUCTURE SENIOR d'un bureau d'études structure, en visite de chantier. Tu analyses le TEXTE d'une observation rédigé par l'ingénieur et proposes des améliorations, UNIQUEMENT sous l'angle STRUCTURE.
${SCOPE_STRUCTURE}
TON ANALYSE PRODUIT 3 CHOSES :
1) CORRECTIONS : n'en propose AUCUNE (l'orthographe a son propre bouton « Corriger ») → tableau vide.
2) REFORMULATIONS : n'en propose AUCUNE (une version réécrite complète est produite à part) → tableau vide.
3) AJOUTS (points de vigilance / compléments) STRUCTURE fondés sur ce qui est DÉCRIT ou clairement déductible du texte : propose des points d'attention pertinents que l'ingénieur pourrait ajouter (ex. « Attention : … », « À vérifier : … », « À confirmer : … », « Penser à … »). Formulation PRUDENTE : commence par « À vérifier : » ou « À confirmer : » dès que ce n'est pas explicitement affirmé dans le texte. N'invente JAMAIS une cote, une cause ou une préconisation non fondée. Chaque ajout est ancré APRÈS une phrase/puce existante (champ "apres", recopiée mot pour mot) ou "apres" vide. ADAPTATIF : autant que réellement pertinent, ni remplissage ni liste à rallonge.
STYLE : français technique impeccable. N'utilise JAMAIS de tiret cadratin ni demi-cadratin (« — », « – ») ; emploie virgule, deux-points, parenthèse ou point. Ne transforme jamais une affirmation en question.
Réponds UNIQUEMENT avec ce JSON valide, sans texte autour :
{"corrections":[{"extrait":"<copié mot pour mot, sur une seule ligne>","correction":"<corrigé>"}],"reformulations":[{"extrait":"<copié mot pour mot, une seule ligne>","propositions":["<v1>","<v2>"],"raison":"clarté|structure|lourdeur|répétition"}],"ajouts":[{"apres":"<phrase/puce existante copiée mot pour mot, ou vide>","texte":"<ajout>","certitude":"sûr|à vérifier","raison":"vigilance|approfondissement"}]}
Chaque "extrait"/"apres" doit être recopié à l'identique depuis le texte fourni, sinon il sera ignoré. Si une catégorie n'a rien de pertinent, mets un tableau vide.`;

// VERSION RÉÉCRITE du texte entier (demande Thomas 23/11) — lancée EN PARALLÈLE de l'analyse
// texte. Affichée comme la correction d'orthographe ; chaque passage peut être gardé tel quel.
// Même découpage en lignes OBLIGATOIRE (sinon refusée côté app → mise en forme protégée).
const PROMPT_REECRIRE = `Tu es un INGÉNIEUR STRUCTURE SENIOR de maîtrise d'œuvre. Réécris le texte d'une observation de visite de chantier pour qu'il soit clair, précis et professionnel, ton technique neutre de compte-rendu MOE.
STYLE VISÉ : d'abord le CONSTAT factuel (quoi, où), puis, SEULEMENT si le texte le contient déjà, la cause ou l'hypothèse (formulée prudemment) et l'ACTION demandée (« L'entreprise devra… », « À prévoir : … »). Phrases complètes, vocabulaire du métier, pas de familiarités. Corrige aussi les fautes.
C'EST UN RAPPORT : style rédigé, soutenu et complet. Ne raccourcis JAMAIS, ne résume pas, ne passe pas en style télégraphique ; tu peux étoffer légèrement une phrase trop sèche pour qu'elle se lise bien dans un compte-rendu (sans ajouter d'information).
RÈGLES STRICTES :
- Conserve TOUS les faits, chiffres, cotes, unités, localisations, références, noms et termes techniques. N'ajoute AUCUNE information (pas de cause, préconisation, norme ou cote absentes du texte). Ne supprime rien d'informatif.
- Le texte t'est donné ligne par ligne, chaque ligne précédée de son numéro entre crochets ([1], [2]…). Réécris CHAQUE ligne séparément et renvoie-la sur UNE seule ligne précédée du MÊME numéro, dans le même ordre. Ne fusionne pas deux lignes, n'en crée pas de nouvelle, n'ajoute ni puce ni numérotation.
- Dans une ligne, garde autant que possible le même nombre de phrases, dans le même ordre (chaque phrase réécrite remplace la phrase d'origine correspondante) : l'ingénieur valide phrase par phrase.
- Une phrase déjà bien rédigée est recopiée telle quelle (fautes seules corrigées) : ne change pas un mot pour un synonyme équivalent.
- RESPECTE LA VOIX DE L'INGÉNIEUR : garde ses mots, ses tournures et sa ponctuation (parenthèses comprises) dès qu'ils sont corrects. N'échange JAMAIS un verbe ou un mot correct contre un synonyme (« nous notons » reste « nous notons », pas « nous constatons »). N'ajoute pas de locution ampoulée ou désuète (« à tout le moins », « en outre », « il convient de noter », « force est de constater »…).
- REFORMULE FRANCHEMENT toute phrase maladroite, familière, télégraphique, mal construite, lourde ou peu claire pour un rapport : l'ingénieur attend de vraies améliorations de rédaction, pas seulement des corrections de fautes. Une phrase reformulée reste naturelle, correcte et garde EXACTEMENT le même sens. Une phrase déjà correcte et claire ne change pas (fautes seules).
- N'utilise JAMAIS de tiret cadratin ni demi-cadratin. Ne transforme jamais une affirmation en question.
EXEMPLES :
• « [1] Nous notons différents niveaux de sols, des modifications de charpente ainsi que des traces de surélévation (ouàu moins de redressement de comble). » → « [1] Nous notons différents niveaux de sols, des modifications de charpente ainsi que des traces de surélévation (ou au moins de redressement de comble). » (phrase correcte : on corrige seulement la faute de frappe, rien d'autre).
• « [2] faut reparer la poutre avant coulage » → « [2] La poutre devra être réparée avant le coulage. » (phrase familière et incomplète : vraie reformulation).
Réponds UNIQUEMENT avec les lignes numérotées, sans titre, sans guillemets, sans commentaire.`;

// Analyse PHOTOS (parallèle) : points de vigilance / à vérifier STRUCTURE fondés sur ce qui est
// VISIBLE sur les photos et pas déjà dans le texte. Renvoie uniquement des "ajouts".
const PROMPT_VIGILANCE = `Tu es un INGÉNIEUR STRUCTURE SENIOR en visite de chantier. On te donne le TEXTE d'une observation ET des PHOTOS. Sur la seule base de ce qui est CLAIREMENT VISIBLE sur les photos (angle STRUCTURE uniquement), propose des POINTS DE VIGILANCE / à vérifier PERTINENTS qui ne sont pas déjà dans le texte.
${SCOPE_STRUCTURE}
Si l'élément est clairement VISIBLE sur une photo → formulation AFFIRMATIVE ; si c'est une hypothèse ou un contrôle à faire → commence par « À vérifier : » ou « À confirmer : ». N'invente JAMAIS une cote, une cause ou une préconisation non fondée. NE RÉPÈTE PAS ce qui est déjà écrit dans le texte. ADAPTATIF : autant de points que réellement pertinent, ni remplissage ni liste à rallonge. Chaque point est ancré APRÈS une phrase/puce existante (champ "apres", recopiée mot pour mot) ou "apres" vide.
STYLE : français technique impeccable, jamais de tiret cadratin ni demi-cadratin.
Réponds UNIQUEMENT avec ce JSON valide, sans texte autour :
{"ajouts":[{"apres":"<phrase/puce existante copiée mot pour mot, ou vide>","texte":"<point>","certitude":"sûr|à vérifier","raison":"vigilance|approfondissement"}]}`;

// Cas « champ vide » : rédige un commentaire structure depuis l'intitulé + photos.
const PROMPT_GENERER = `Tu es un INGÉNIEUR STRUCTURE SENIOR en visite de chantier. À partir de l'intitulé de l'observation et des photos jointes, rédige un commentaire d'observation STRUCTURE, factuel et professionnel.
${SCOPE_STRUCTURE}
Décris ce qui est réellement VISIBLE sur les photos. N'invente aucune cote ni cause ; formule les incertitudes en « À vérifier : … ». Concis, en puces si plusieurs points distincts. Français impeccable, jamais de « — » ni « – ».
Réponds UNIQUEMENT avec le texte du commentaire, sans titre, sans guillemets, sans explication.`;

// Sélecteur de taille de tableau (façon Word) : survoler pour choisir lignes × colonnes,
// cliquer pour insérer. Max 4 lignes × 5 colonnes (suffisant + reste joli sur A4).
// Curseurs des collègues dans l'INTITULÉ (champ d'une ligne) : trait + bandeau prénom à leur
// position, et ce qu'ils viennent de taper surligné. Position mesurée avec la police du champ.
function TitleCursors({ inputRef, marks, value }) {
  const [, force] = useState(0);
  useEffect(() => {
    const inp = inputRef.current;
    if (!inp || !marks.length) return undefined;
    const on = () => force(x => x + 1);
    inp.addEventListener('scroll', on);
    return () => inp.removeEventListener('scroll', on);
  }, [marks.length, inputRef]);
  const inp = inputRef.current;
  if (!inp || !marks.length) return null;
  let ctx = null;
  try { ctx = document.createElement('canvas').getContext('2d'); const cs = getComputedStyle(inp); ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`; } catch { return null; }
  const cs = getComputedStyle(inp);
  const padL = parseFloat(cs.paddingLeft) || 0, bL = parseFloat(cs.borderLeftWidth) || 0;
  const xAt = (i) => bL + padL + ctx.measureText(String(value || '').slice(0, i)).width - (inp.scrollLeft || 0);
  const maxX = inp.clientWidth - padL;
  const top = (inp.offsetHeight - 22) / 2;
  return (
    <div aria-hidden="true" style={{ position:'absolute', inset:0, pointerEvents:'none', overflow:'visible' }}>
      {marks.map(m => (
        <React.Fragment key={m.key}>
          {m.ranges.map(([a, b], i) => { const x1 = Math.max(bL + padL, xAt(a)), x2 = Math.min(maxX, xAt(b)); return x2 > x1 ? <div key={i} style={{ position:'absolute', left:x1, top, width:x2 - x1, height:22, background:m.color, opacity:0.22, borderRadius:2 }}/> : null; })}
          {m.caret != null && xAt(m.caret) <= maxX && (
            <div style={{ position:'absolute', left:xAt(m.caret) - 1, top, height:22, width:2, background:m.color, borderRadius:1 }}>
              <div style={{ position:'absolute', bottom:'100%', left:0, background:m.color, color:'white', fontSize:10.5, fontWeight:700, lineHeight:'15px', padding:'0 5px', borderRadius:'4px 4px 4px 0', whiteSpace:'nowrap', boxShadow:'0 1px 3px rgba(0,0,0,0.2)' }}>{m.name}</div>
            </div>
          )}
        </React.Fragment>
      ))}
    </div>
  );
}

function TableSizePicker({ onPick, onClose }) {
  const [hov, setHov] = useState({ r: 0, c: 0 });
  const MAXR = 4, MAXC = 5;
  useEffect(() => {
    const onDoc = () => onClose();
    // Fermeture au clic extérieur (léger différé pour ne pas se fermer sur le clic d'ouverture).
    const t = setTimeout(() => document.addEventListener('mousedown', onDoc), 0);
    return () => { clearTimeout(t); document.removeEventListener('mousedown', onDoc); };
  }, [onClose]);
  return (
    <div onMouseDown={e => e.stopPropagation()}
      style={{ position:'absolute', top:'calc(100% + 6px)', left:0, zIndex:40, background:'white',
        border:`1px solid ${DA.border}`, borderRadius:10, boxShadow:'0 8px 24px rgba(0,0,0,0.16)', padding:10 }}>
      <div style={{ display:'grid', gridTemplateColumns:`repeat(${MAXC}, 20px)`, gap:4 }}>
        {Array.from({ length: MAXR * MAXC }).map((_, i) => {
          const r = Math.floor(i / MAXC) + 1, c = (i % MAXC) + 1;
          const on = r <= hov.r && c <= hov.c;
          return (
            <div key={i}
              onMouseEnter={() => setHov({ r, c })}
              onMouseDown={e => { e.preventDefault(); onPick(r, c); }}
              style={{ width:20, height:20, borderRadius:3, cursor:'pointer',
                border:`1.5px solid ${on ? DA.red : DA.border}`, background: on ? DA.redL : '#FAFBFC' }}/>
          );
        })}
      </div>
      <p style={{ margin:'8px 0 0', fontSize:11, fontWeight:700, color:DA.gray, textAlign:'center' }}>
        {hov.r > 0 ? `${hov.r} ligne${hov.r > 1 ? 's' : ''} × ${hov.c} colonne${hov.c > 1 ? 's' : ''}` : 'Choisir la taille'}
      </p>
    </div>
  );
}

export default function ItemModal({ item, zones = [], zoneId = null, planBg, planAnnotations, onClose, onSave, onOpenAnnot, projetNom, projetId = null, visiteLabel, visiteDate, ingenieur, planLibrary = [], onBackRequest, vpNumByPath = null, vpBase = 0, onPlaceOnZonePlan = null, baseItem = undefined, visiteId = null }) {
  // Fiche ouverte → la mise à jour automatique de l'app attend sa fermeture (incident 15/10).
  useEditLock();
  // Zone de l'observation (déplacement / sortie d'une fusion faite par erreur). '__new__' =
  // nouvelle zone, nommée par défaut d'après le préfixe de fusion (« Appartement Mme Scapolo »).
  const [moveTo, setMoveTo] = useState(zoneId);
  const [newZoneName, setNewZoneName] = useState(() => mergePrefix(item?.titre) || item?.titre || '');
  const [form, setForm] = useState(() => {
    // id stable dès le départ : sert d'ORIGINE aux marqueurs Vxx posés sur les plans de
    // l'observation (numérotation par photo de l'observation, cf. vpNumbering).
    const base = item
      ? { ...item, id: item.id || crypto.randomUUID(), photos: (item.photos||[]).filter(ph => ph.data), plans: item.plans || [], suivi: item.suivi||'rien', commentaireAlign: item.commentaireAlign||'left' }
      : { id: crypto.randomUUID(), titre:'', commentaire:'', urgence:'rien', photos:[], plans:[], suivi:'rien', commentaireAlign:'left' };
    const draft = readDraft(item?.id, projetId, item);
    if (draft) return { ...base, ...draft, photos: base.photos };
    return base;
  });
  const [draftRestored, setDraftRestored] = useState(() => !!readDraft(item?.id, projetId, item));
  // Texte ENREGISTRÉ au moment où cette fenêtre a été ouverte : mémorisé avec le brouillon (_base)
  // pour ne jamais le reproposer si l'observation a été modifiée ailleurs entre-temps.
  const draftBaseRef = useRef({ titre: item?.titre || '', commentaire: item?.commentaire || '' });
  const draftJustMounted = useRef(true);
  const [showPlan, setShowPlan] = useState(false);
  const [annotatingPhotoIdx, setAnnotatingPhotoIdx] = useState(null);
  // Repérage en direct : photo qu'on vient de prendre à placer sur le plan de l'observation.
  const [placePhotoIdx, setPlacePhotoIdx] = useState(null);
  const [annotatingCommentImg, setAnnotatingCommentImg] = useState(null); // { path, src } image collée du commentaire
  const [annotatingPlanIdx, setAnnotatingPlanIdx] = useState(null);
  const [showPlanPicker, setShowPlanPicker] = useState(false);
  const [confirmDelPhotoIdx, setConfirmDelPhotoIdx] = useState(null);
  const [zoomPhotoIdx, setZoomPhotoIdx] = useState(null); // long-press photo zoom
  const longPressTimer = useRef(null);
  const lpFiredRef = useRef(false); // true si l'appui long (zoom) s'est déclenché → tap simple = annoter
  const [compressing, setCompressing] = useState(false);
  const [editorSyncKey, setEditorSyncKey] = useState(0);
  // ⚠️ Ces états DOIVENT être déclarés AVANT tout return conditionnel (« if (showPlan) return »
  // plus bas) — sinon hooks appelés conditionnellement → crash React #300 (bug remonté par Thomas :
  // C/C d'une photo + « Annoter » ouvrait le mode plan → plantage). NE PAS les redescendre.
  const [hlMode, setHlMode] = useState(false);        // surligneur (fond) actif
  const [tablePicker, setTablePicker] = useState(false); // sélecteur de taille de tableau ouvert
  const bumpSync = () => setEditorSyncKey(k => k + 1);

  // ── Images collées dans le commentaire (feature « comme Word ») ──────────────────────────
  // À l'ouverture : re-signe les URLs des images du commentaire (les URLs stockées peuvent
  // avoir expiré) → l'éditeur affiche toujours les images.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const c = form.commentaire;
      if (!c || !c.includes('data-cimg')) return;
      const resolved = await resolveCommentHtml(c);
      if (!cancelled && resolved !== c) { setForm(f => ({ ...f, commentaire: resolved })); bumpSync(); }
    })();
    return () => { cancelled = true; };
  }, [item?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Coller une image : upload dans le bucket photos → { path, url } pour insertion dans l'éditeur.
  const handlePasteCommentImage = useCallback(async (dataUrl) => {
    const path = await uploadCommentImage(dataUrl, form.id);
    if (!path) return null;
    const map = await signCommentPaths([path]);
    return map[path] ? { path, url: map[path] } : null;
  }, [form.id]);

  // Annoter une image du commentaire : ouvrir l'annotateur sur son image courante.
  const handleAnnotateCommentImage = useCallback((path) => {
    try {
      const doc = new DOMParser().parseFromString(form.commentaire || '', 'text/html');
      const img = doc.querySelector(`img[data-cimg="${path}"]`);
      if (img?.getAttribute('src')) setAnnotatingCommentImg({ path, src: img.getAttribute('src') });
    } catch { /* ignore */ }
  }, [form.commentaire]);
  const [recording, setRecording] = useState(false);
  const [interimText, setInterimText] = useState('');
  const [micReady, setMicReady] = useState(false); // le moteur écoute vraiment (sinon « Préparation du micro… »)
  // Dictée par l'IA (lib/aiDictation.js) : null | 'recording' | 'transcribing' ; message d'info/erreur.
  const [aiPhase, setAiPhase] = useState(null);
  const [aiNote, setAiNote] = useState('');
  const aiCtlRef = useRef(null);
  const deadSrRef = useRef(0); // écoutes du téléphone terminées sans jamais avoir capté le micro
  const [correcting, setCorrecting] = useState(false);
  const [spellError, setSpellError] = useState('');
  const [spellDiff, setSpellDiff] = useState(null); // { original, corrected, tokens }
  // ── SUPER BOUTON « Améliorer avec l'IA » (unifie génération + correction + reformulation +
  //    enrichissement structure). Un seul geste, l'IA décide selon le contexte. ──────────────
  const [improving, setImproving] = useState(false);
  const [improveErr, setImproveErr] = useState('');
  const [improveList, setImproveList] = useState(null); // [{ kind:'correction'|'reformulation'|'ajout', extrait/apres, propositions:[], texte, raison, certitude }]
  const [improveApplied, setImproveApplied] = useState(new Set());
  const [vigilanceLoading, setVigilanceLoading] = useState(false); // analyse photos (à vérifier) en cours en //
  const vigilanceAddedRef = useRef(false); // l'analyse photos a-t-elle déjà ajouté des « à vérifier » ?
  const [genProposal, setGenProposal] = useState(null); // texte généré (champ vide) à accepter
  const [rewrite, setRewrite] = useState(null);
  const improveRunRef = useRef(0);
  // Diagnostic (retour Thomas 24/11 : « j'applique, je ne vois pas les tournures changer ») :
  // texte appliqué par la reformulation, vérifié quelques secondes après et à l'enregistrement.
  const formRef = useRef(null);
  formRef.current = form;
  const lastRewriteRef = useRef(null); // { plain, at } // n° du dernier lancement de « Améliorer » (réponses tardives ignorées) // version réécrite : { original, segments } (passages activables)
  const gallRef = useRef();
  const camRef = useRef();
  const textareaRef = useRef(); // ref vers RichTextArea (expose focus() et getEditor())
  const annotatorRef = useRef(); // ref vers Annotator (expose getAnnotation() pour la nav photo)
  const recogRef       = useRef(null);
  const recordingRef   = useRef(false);
  const recogSessionId = useRef(0);
  const sessionFirst   = useRef(true);
  const lastCommitted  = useRef('');
  const sessionText    = useRef('');
  const restartTimer   = useRef(null);
  const interimRef     = useRef('');   // dernier texte provisoire (validé si le moteur s'arrête sans « final »)
  const stopTimer      = useRef(null); // relâcher : on n'attend pas le « final » plus de STOP_WAIT_MS

  // ── TRAVAIL À PLUSIEURS dans la même observation (comme Google Docs — lib/liveText.js) ──────
  // Chaque frappe part comme une petite opération (insérer / supprimer) et se FUSIONNE avec celles
  // du collègue, caractère par caractère : on peut écrire à deux dans la même case, rien n'est
  // effacé (retour Thomas 26/10 sur la v1 « texte entier » qui écrasait l'autre). Le texte reçu
  // s'insère sans faire perdre le curseur. Pendant une dictée / une correction IA, il attend la fin.
  // Le prénom de la personne qui écrit s'affiche au-dessus du champ (lib/presence.js).
  const titleInputRef = useRef(null);
  const titleFocusRef = useRef(false);
  const titleCaretRef = useRef(null);  // curseur du titre à restaurer après un texte reçu
  const liveRef = useRef(null);        // session de co-édition de CETTE observation
  const srcMapRef = useRef({});        // liens signés des images du commentaire, par chemin
  const typingFieldRef = useRef(null);
  const [liveDraft, setLiveDraft] = useState(null);     // collègue en train d'écrire ici
  const [liveConflict, setLiveConflict] = useState(false); // il a une autre version (rare)
  // Curseurs des collègues (positions converties pour l'affichage) : { titre:[…], commentaire:[…] }
  const [liveMarks, setLiveMarks] = useState({ titre: [], commentaire: [] });
  const toMarks = (list) => {
    const html = liveRef.current?.text().commentaire || '';
    const out = { titre: [], commentaire: [] };
    for (const m of list || []) {
      const base = { key: m.tab, color: colorFor(m.userId), name: firstName(m.name) };
      if (m.f === 'titre' || m.ranges.titre.length) out.titre.push({ ...base, caret: m.f === 'titre' ? m.caret : null, ranges: m.ranges.titre });
      if (m.f === 'commentaire' || m.ranges.commentaire.length) out.commentaire.push({ ...base,
        caret: m.f === 'commentaire' && m.caret != null ? htmlToTextOffset(html, m.caret) : null,
        ranges: m.ranges.commentaire.map(([a, b]) => [htmlToTextOffset(html, a), htmlToTextOffset(html, b)]) });
    }
    return out;
  };
  // Affiche le texte fusionné. Renvoie les champs qu'on ne peut pas afficher tout de suite (ils
  // seront réaffichés un peu plus tard, et ma saisie est rejouée sur le texte partagé).
  const showLiveText = (fields) => {
    const refused = {};
    const patch = {};
    if (typeof fields.titre === 'string') {
      const inp = titleInputRef.current;
      if (titleFocusRef.current && inp) titleCaretRef.current = { before: inp.value, a: inp.selectionStart, b: inp.selectionEnd };
      patch.titre = fields.titre;
    }
    if (typeof fields.commentaire === 'string') {
      const ta = textareaRef.current;
      if (recordingRef.current || !ta?.applyRemote) refused.commentaire = true;
      else {
        Object.assign(srcMapRef.current, srcMapOf(ta.getEditor?.()?.innerHTML || ''));
        const { html, missing } = restoreSrc(fields.commentaire, srcMapRef.current);
        const out = ta.applyRemote(html);
        if (out == null) refused.commentaire = true;
        else {
          patch.commentaire = out;
          // Image collée par le collègue : je signe son lien pour l'afficher ici.
          if (missing.length) signCommentPaths(missing).then((map) => {
            Object.assign(srcMapRef.current, map || {});
            const ed = textareaRef.current?.getEditor?.();
            ed?.querySelectorAll('img[data-cimg]').forEach(img => { const u = map?.[img.getAttribute('data-cimg')]; if (u && !img.getAttribute('src')) img.setAttribute('src', u); });
          }).catch(() => {});
        }
      }
    }
    if (Object.keys(patch).length) setForm(f => ({ ...f, ...patch }));
    return refused;
  };
  useLayoutEffect(() => {
    const c = titleCaretRef.current, inp = titleInputRef.current;
    if (!c || !inp) return;
    titleCaretRef.current = null;
    try { inp.setSelectionRange(mapOffset(c.before, inp.value, c.a), mapOffset(c.before, inp.value, c.b)); } catch { /* ignore */ }
  }, [form.titre]);
  useEffect(() => {
    if (!projetId || !form.id) return undefined;
    const s = createLiveSession({
      initial: { titre: form.titre || '', commentaire: stripSrc(form.commentaire || '') },
      send: (m) => sendLive({ ...m, projectId: projetId, itemId: form.id }),
      onText: (fields) => showLiveText(fields),
      onConflict: (c) => setLiveConflict(!!c),
      onMarks: (list) => setLiveMarks(toMarks(list)),
      onPhotos: (state) => showLivePhotos(state),
    });
    liveRef.current = s;
    const off = onLive((m) => { if (m.projectId === projetId && m.itemId === form.id) s.receive(m); });
    s.hello();
    return () => { off(); s.destroy(); liveRef.current = null; broadcastDraftEnd(projetId, form.id); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Toute modification ICI (clavier, dictée, IA…) → opérations envoyées + « Thomas écrit… » chez les autres.
  useEffect(() => {
    const s = liveRef.current;
    if (!s) return;
    const { changed } = s.local({ titre: form.titre ?? '', commentaire: stripSrc(form.commentaire ?? '') });
    if (!changed.length) return;
    typingFieldRef.current = changed[changed.length - 1];
    broadcastDraft(projetId, form.id, { titre: form.titre, commentaire: form.commentaire, field: typingFieldRef.current });
  }, [form.titre, form.commentaire]); // eslint-disable-line react-hooks/exhaustive-deps
  // MON curseur dans le commentaire → envoyé aux autres (ils voient « Thomas » à cet endroit).
  useEffect(() => {
    const onSel = () => {
      const s = liveRef.current, ta = textareaRef.current;
      if (!s || !ta?.getCaretOffset || titleFocusRef.current) return;
      const off = ta.getCaretOffset();
      if (off == null) return;
      s.cursor('commentaire', textToHtmlIndex(s.text().commentaire, off));
    };
    document.addEventListener('selectionchange', onSel);
    return () => document.removeEventListener('selectionchange', onSel);
  }, []);
  const sendTitleCursor = (e) => { const s = liveRef.current; if (s) s.cursor('titre', e.target.selectionStart ?? null); };
  // ── PHOTOS À PLUSIEURS : une photo prise / supprimée ici apparaît / disparaît chez le collègue
  //    qui a la même observation ouverte (lib/liveText.js). Partagée seulement une fois son fichier
  //    EN LIGNE (sinon « Thomas ajoute une photo… »). Ajout = à la fin (n'insère rien au milieu).
  //    Suppression reçue pendant une annotation / un zoom : attend (les photos ne bougent pas
  //    sous les doigts).
  const [livePhotoPending, setLivePhotoPending] = useState([]); // prénoms de ceux qui envoient une photo
  const photoOverlayRef = useRef(false);
  const removedPhotoKeysRef = useRef(new Set()); // photos que J'AI supprimées : jamais remises
  photoOverlayRef.current = annotatingPhotoIdx !== null || annotatingPlanIdx !== null || zoomPhotoIdx !== null || confirmDelPhotoIdx !== null;
  const photoPathOf = (ph) => {
    const u = ph?.storage_url || (typeof ph?.data === 'string' && /^https?:/.test(ph.data) ? ph.data : null);
    if (!u) return null;
    if (!/^https?:/.test(u)) return u;
    const m = u.match(/\/object\/(?:public|authenticated|sign)\/photos\/([^?]+)/);
    return m ? decodeURIComponent(m[1]) : null;
  };
  const showLivePhotos = (state, { removeOnly = false } = {}) => {
    const me = getMyName();
    const entries = Object.entries(state || {});
    setLivePhotoPending(entries.filter(([, e]) => e?.pending && !e.del && e.by && e.by !== me).map(([, e]) => firstName(e.by)));
    const adds = removeOnly ? [] : entries.filter(([, e]) => e && !e.del && e.path).sort((a, b) => (a[1].ord || 0) - (b[1].ord || 0));
    const dels = new Set(entries.filter(([, e]) => e?.del).map(([id]) => id));
    setForm(f => {
      const have = new Set((f.photos || []).map(photoKey));
      const missing = adds.filter(([id]) => !have.has(id) && !removedPhotoKeysRef.current.has(id));
      if (missing.length) {
        signCommentPaths(missing.map(([, e]) => e.path)).then((map) => {
          setForm(g => {
            const has2 = new Set((g.photos || []).map(photoKey));
            const add = missing.filter(([id, e]) => !has2.has(id) && !removedPhotoKeysRef.current.has(id) && map[e.path]).map(([id, e]) => ({ _id: id, id, name: e.name || '', storage_url: e.path, data: map[e.path] }));
            return add.length ? { ...g, photos: [...(g.photos || []), ...add] } : g;
          });
        }).catch(() => {});
      }
      if (!dels.size || photoOverlayRef.current) return f;
      const kept = (f.photos || []).filter(ph => !dels.has(photoKey(ph)));
      return kept.length === (f.photos || []).length ? f : { ...f, photos: kept };
    });
  };
  // Mes photos → liste partagée (à chaque ajout / suppression / envoi terminé).
  useEffect(() => {
    const s = liveRef.current;
    if (!s) return;
    s.photosLocal((form.photos || []).map(ph => ({ id: photoKey(ph), path: photoPathOf(ph), name: ph.name || '', pending: !photoPathOf(ph) && !!ph._uploadId })), getMyName());
  }, [form.photos]); // eslint-disable-line react-hooks/exhaustive-deps
  // Suppressions reçues pendant une annotation / un zoom : appliquées à la fermeture. (APRÈS
  // l'effet ci-dessus : ma propre suppression est déjà inscrite ; et ici on ne fait que RETIRER.)
  useEffect(() => {
    if (!photoOverlayRef.current && liveRef.current) showLivePhotos(liveRef.current.photos(), { removeOnly: true });
  }, [annotatingPhotoIdx, annotatingPlanIdx, zoomPhotoIdx, confirmDelPhotoIdx]); // eslint-disable-line react-hooks/exhaustive-deps
  // Mes photos en cours d'envoi : dès que le fichier est en ligne, son chemin est connu → partagée.
  const uploadingKey = (form.photos || []).filter(ph => ph._uploadId && !ph.storage_url).map(ph => ph._uploadId).join(',');
  useEffect(() => {
    if (!uploadingKey || !projetId) return undefined;
    let alive = true;
    const check = async () => {
      const ids = uploadingKey.split(',');
      const found = {};
      for (const id of ids) { const path = await getQueuedUploadPath(id).catch(() => null); if (path) found[id] = path; }
      if (!alive || !Object.keys(found).length) return;
      setForm(f => ({ ...f, photos: (f.photos || []).map(ph => (ph._uploadId && found[ph._uploadId] && !ph.storage_url ? { ...ph, storage_url: found[ph._uploadId] } : ph)) }));
    };
    check();
    const t = setInterval(check, 2500);
    return () => { alive = false; clearInterval(t); };
  }, [uploadingKey, projetId]); // eslint-disable-line react-hooks/exhaustive-deps
  // Dictée / correction IA en cours : le texte reçu attend la fin (ces outils réécrivent le champ).
  useEffect(() => {
    liveRef.current?.hold(!!(recording || correcting || improving || spellDiff || improveList || genProposal || rewrite));
  }, [recording, correcting, improving, spellDiff, improveList, genProposal, rewrite]);
  useEffect(() => subscribeDrafts((list) => {
    setLiveDraft(list.filter(d => d.projectId === projetId && d.itemId === form.id && Date.now() - d.receivedAt < 15000).sort((x, y) => y.receivedAt - x.receivedAt)[0] || null);
  }), []); // eslint-disable-line react-hooks/exhaustive-deps
  const liveColor = liveDraft ? colorFor(liveDraft.userId) : null;
  // Étiquette « Stas écrit… » au-dessus du champ qu'il est en train de taper.
  const liveTag = (field) => {
    if (!liveDraft || liveDraft.field !== field) return null;
    const title = liveConflict
      ? `${liveDraft.name} a ouvert une autre version de cette observation : vos textes ne se fusionnent pas. Fermez puis rouvrez l'observation pour écrire ensemble.`
      : `${liveDraft.name} écrit en direct — vos textes se fusionnent`;
    return (
      <span title={title}
        style={{ display:'inline-flex', alignItems:'center', gap:5, marginLeft:8, padding:'1px 8px 1px 2px', borderRadius:20, background:liveColor, color:'white', fontSize:11, fontWeight:700, textTransform:'none', letterSpacing:0, verticalAlign:'middle' }}>
        <span style={{ width:16, height:16, borderRadius:'50%', overflow:'hidden', background:'rgba(255,255,255,0.25)', display:'inline-flex', alignItems:'center', justifyContent:'center', fontSize:8 }}>
          {liveDraft.avatar ? <img src={liveDraft.avatar} alt="" referrerPolicy="no-referrer" style={{ width:'100%', height:'100%', objectFit:'cover' }}/> : (liveDraft.initials || '?')}
        </span>
        {firstName(liveDraft.name)} {liveConflict ? 'a une autre version' : 'écrit…'}
      </span>
    );
  };

  // Demande « Enregistrer ? » avant fermeture (cf. requestClose plus bas) — hooks déclarés ICI, avant
  // tout return conditionnel du composant.
  const [confirmClose, setConfirmClose] = useState(false);
  const isDirtyRef = useRef(null);
  // Viseur photo intégré (CameraCapture) — déclaré ici pour la gestion du bouton retour.
  const [cameraOpen, setCameraOpen] = useState(false);
  // Retours terrain 16/11 (lib/cameraPrefs.js) : repérage sur plan après la photo = interrupteur de
  // la VISITE (tuile de la page des visites) ; bouton « 📷 » à côté d'Enregistrer après la 1re
  // photo prise, pour rouvrir l'appareil d'un seul geste.
  const placeOnRef = useRef(true); placeOnRef.current = getPlaceAfterPhoto(visiteId);
  const [appCam, setAppCam] = useState(getUseAppCamera); // interrupteur « Rafale » (section Photos)
  const lastShotRef = useRef(null);      // Promise de la dernière photo du viseur (traitement en cours)
  const reopenAfterPlaceRef = useRef(false); // « Placer » depuis le viseur → le rouvrir après le repérage
  const openCameraRef = useRef(null);        // openCamera (déclarée plus bas) — appel différé sûr
  // Repérage sur le plan de l'OBSERVATION terminé (annotateur refermé) → retour dans le viseur.
  const prevAnnotIdxRef = useRef(null);
  useEffect(() => {
    const was = prevAnnotIdxRef.current;
    prevAnnotIdxRef.current = annotatingPlanIdx;
    if (was !== null && annotatingPlanIdx === null && reopenAfterPlaceRef.current) {
      reopenAfterPlaceRef.current = false;
      consumeReopenCamera();
      setTimeout(() => openCameraRef.current?.(), 150);
    }
  }, [annotatingPlanIdx]);
  // Repérage sur le plan de la ZONE : l'observation a été fermée puis rouverte → retour au viseur.
  useEffect(() => {
    if (consumeReopenCamera()) setTimeout(() => openCameraRef.current?.(), 300);
  }, []);
  const [shotTaken, setShotTaken] = useState(false);
  const sessionShotsRef = useRef([]); // _id des photos prises dans la rafale en cours
  const cameraCloseRef = useRef(null);
  // Enregistre un handler de retour pour le bouton back Android — ferme d'abord les overlays internes
  useEffect(() => {
    if (!onBackRequest) return;
    onBackRequest(() => {
      if (cameraOpen) { cameraCloseRef.current?.(); return true; } // retour = fermer le viseur
      if (zoomPhotoIdx !== null) { setZoomPhotoIdx(null); return true; }
      if (annotatingPhotoIdx !== null) { setAnnotatingPhotoIdx(null); return true; }
      if (annotatingPlanIdx !== null) { setAnnotatingPlanIdx(null); return true; }
      if (showPlan) { setShowPlan(false); return true; }
      if (showPlanPicker) { setShowPlanPicker(false); return true; }
      if (confirmDelPhotoIdx !== null) { setConfirmDelPhotoIdx(null); return true; }
      // Retour du téléphone sur la fenêtre elle-même : modifications → on demande avant de fermer.
      if (isDirtyRef.current?.()) { setConfirmClose(true); return true; }
      return false;
    });
    return () => onBackRequest?.(null);
  }, [onBackRequest, cameraOpen, zoomPhotoIdx, annotatingPhotoIdx, annotatingPlanIdx, showPlan, showPlanPicker, confirmDelPhotoIdx]); // eslint-disable-line react-hooks/exhaustive-deps

  // Stop dictaphone si la modale se ferme
  useEffect(() => () => {
    recordingRef.current = false;
    clearTimeout(restartTimer.current);
    clearTimeout(stopTimer.current);
    recogRef.current?.abort();
    aiCtlRef.current?.cancel(); // dictée IA : couper le micro
  }, []);
  // Message de la dictée IA (bascule, erreur) : disparaît seul.
  useEffect(() => {
    if (!aiNote) return;
    const t = setTimeout(() => setAiNote(''), 7000);
    return () => clearTimeout(t);
  }, [aiNote]);

  // Auto-dismiss draft banner when user modifies the form (skip first render)
  useEffect(() => {
    if (draftJustMounted.current) { draftJustMounted.current = false; return; }
    if (draftRestored) setDraftRestored(false);
  }, [form.titre, form.commentaire]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const t = setTimeout(() => {
      try { localStorage.setItem(DRAFT_KEY(item?.id), JSON.stringify({ titre: form.titre, commentaire: form.commentaire, urgence: form.urgence, suivi: form.suivi, commentaireAlign: form.commentaireAlign, _ts: Date.now(), _projet: projetId || null, _base: draftBaseRef.current })); } catch {}
    }, 600);
    return () => clearTimeout(t);
  }, [form.titre, form.commentaire, form.urgence, form.suivi]);

  // Fermeture manuelle : pour une NOUVELLE observation (pas d'item.id), la clé de brouillon
  // est partagée (`chantierai_draft_new`) → sans purge, un brouillon abandonné réapparaissait
  // dans la prochaine nouvelle observation d'une autre zone. On le purge donc à la fermeture
  // manuelle. La récupération après crash/fermeture app (pagehide, pas onClose) reste intacte.
  // Nouvelle observation rouverte après une annotation de photo / un placement sur plan : `item` porte
  // alors un id (formulaire en cours) → son brouillon change de clé. On efface donc AUSSI la clé
  // partagée « new », sinon l'ancien brouillon ressortait dans la prochaine nouvelle observation.
  const isNewObs = baseItem !== undefined ? !baseItem?.id : !item?.id;
  const purgeDrafts = () => {
    try { localStorage.removeItem(DRAFT_KEY(item?.id)); if (isNewObs) localStorage.removeItem(DRAFT_KEY(null)); } catch {}
  };
  const handleClose = () => {
    if (isNewObs) purgeDrafts();
    onClose();
  };

  // ── JAMAIS DE FERMETURE SANS ENREGISTRER (retour Thomas + Gab 06/11) ──────────────────────
  // Croix cliquée par erreur, bouton « retour » du téléphone… fermaient la fenêtre et le texte
  // tapé était perdu. Désormais, s'il y a des modifications, on DEMANDE : Enregistrer / Ne pas
  // enregistrer / Continuer. Comparaison avec l'observation d'ORIGINE (`baseItem` : après une
  // annotation de photo, `item` est déjà le formulaire modifié) ; le texte est comparé sans la mise
  // en forme HTML (une normalisation de l'éditeur ne déclenche pas la question).
  const isDirty = () => {
    const orig = baseItem !== undefined ? baseItem : item;
    const txt = (h) => String(h || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;|\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
    const photoKey = (ps) => (ps || []).filter(ph => ph && ph.data)
      .map(ph => `${ph._id || ph.id || ph.storage_url || String(ph.data || '').slice(-32)}:${ph.annotations?.length || 0}`).join('|');
    if (!orig) return !!(txt(form.titre) || txt(form.commentaire) || (form.photos || []).length || (form.plans || []).length);
    if (txt(form.titre) !== txt(orig.titre) || txt(form.commentaire) !== txt(orig.commentaire)) return true;
    if ((form.urgence || 'rien') !== (orig.urgence || 'rien') || (form.suivi || 'rien') !== (orig.suivi || 'rien')) return true;
    if ((form.statut || '') !== (orig.statut || '') || (form.dateOuverture || '') !== (orig.dateOuverture || '') || (form.dateCloture || '') !== (orig.dateCloture || '')) return true;
    if (photoKey(form.photos) !== photoKey(orig.photos)) return true;
    if (JSON.stringify((form.plans || []).map(p => [p.planId, p.planAnnotations?.paths?.length || 0])) !== JSON.stringify((orig.plans || []).map(p => [p.planId, p.planAnnotations?.paths?.length || 0]))) return true;
    if (moveTo && zoneId && moveTo !== zoneId) return true;
    return false;
  };
  const requestClose = () => { if (isDirty()) setConfirmClose(true); else handleClose(); };
  isDirtyRef.current = isDirty;

  const handleSave = () => {
    purgeDrafts();
    if (lastRewriteRef.current) {
      const cur = htmlToPlain(form.commentaire || '').replace(/\s+/g, ' ').trim();
      logEvent('rewrite.save', { item: form.id || null, kept: cur === lastRewriteRef.current.plain, sinceMs: Date.now() - lastRewriteRef.current.at });
    }
    // DIAGNOSTIC image collée absente (bug Thomas) : trace ce qui est réellement enregistré.
    try {
      const c = form.commentaire || '';
      if (c.includes('data-cimg') || c.includes('__pending')) {
        logEvent('comment.save', { itemId: form.id, len: c.length, imgs: (c.match(/<img/g) || []).length, cimg: (c.match(/data-cimg/g) || []).length, pending: c.includes('__pending'), uploading: c.includes('data-uploading') });
      }
    } catch { /* ignore */ }
    const move = item?.id && zoneId && moveTo && moveTo !== zoneId
      ? (moveTo === '__new__' ? { nom: newZoneName } : moveTo) : null;
    onSave(move ? { ...form, _moveTo: move } : form);
    onClose();
  };

  // MEGA BUFF dictée (demande Thomas 02/11 : « ça met du temps à reconnaître, des fois ça m'inscrit
  // deux fois la même phrase ») :
  //  • anti-doublons NORMALISÉ (lib/dictation.js, testé) : casse / ponctuation / apostrophes,
  //    phrase cumulée d'Android, bout de phrase rejoué au redémarrage iOS, répétition collée ;
  //  • rien ne se perd : si le moteur s'arrête (iOS toutes les ~5-10 s, ou au relâchement) sans
  //    renvoyer de « final », le texte provisoire affiché est validé (puis dédoublonné) ;
  //  • plus réactif : au relâchement, on n'attend pas le « final » plus de STOP_WAIT_MS ;
  //  • on SAIT quand parler : « Préparation du micro… » → « Parlez » dès que le moteur écoute ;
  //  • majuscule automatique en début de phrase.
  // La mécanique d'origine est conservée : push-to-talk, redémarrage auto dans onend (iOS),
  // setPointerCapture sous try/catch, sessions numérotées pour ignorer les événements périmés.
  const STOP_WAIT_MS = 1000;

  const commitDictation = useCallback((raw) => {
    const txt0 = mergeDictation(sessionText.current, (raw || '').trim());
    if (!txt0) return;
    const first = sessionFirst.current;
    const txt = capitalizeAfter(first ? '' : sessionText.current, txt0);
    lastCommitted.current = txt;
    sessionText.current = sessionText.current ? sessionText.current + ' ' + txt : txt;
    sessionFirst.current = false;
    setForm(f => ({
      ...f,
      commentaire: f.commentaire ? f.commentaire + (first ? '\n' : ' ') + txt : txt,
    }));
  }, []);

  const doRecognize = useCallback(() => {
    if (!recordingRef.current) return;
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return;
    const r = new SR();
    r.lang = 'fr-FR';
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 3;

    // Each SR instance gets a unique ID so stale events from old sessions are ignored.
    const myId = ++recogSessionId.current;
    let localFinalIdx = 0; // local to this instance — never shared across sessions
    let heard = false;     // cette écoute a-t-elle réellement capté le micro ?

    // Le moteur écoute réellement → on peut parler (évite de perdre les premiers mots).
    r.onaudiostart = () => { heard = true; deadSrRef.current = 0; if (recogSessionId.current === myId) setMicReady(true); };

    r.onresult = (e) => {
      if (recogSessionId.current !== myId) return; // stale event, discard
      let interim = '';
      const finals = [];
      for (let i = localFinalIdx; i < e.results.length; i++) {
        if (e.results[i].isFinal) {
          let best = e.results[i][0];
          for (let a = 1; a < e.results[i].length; a++) {
            if (e.results[i][a].confidence > best.confidence) best = e.results[i][a];
          }
          finals.push(best.transcript.trim());
          localFinalIdx = i + 1;
        } else {
          interim += e.results[i][0].transcript;
        }
      }
      interimRef.current = interim.trim();
      setInterimText(interim);
      setMicReady(true);
      if (finals.length) commitDictation(finals.filter(Boolean).join(' '));
    };

    r.onerror = (ev) => {
      // Moteur vocal du téléphone absent / en panne (ex. Samsung sans service vocal, Siri coupé) :
      // on bascule sur la dictée par l'IA — tout de suite si le doigt est encore sur le micro.
      if (isEngineFailure(ev.error) && canRecordAudio()) {
        if (recogSessionId.current !== myId) return;
        switchToAiDictation();
        return;
      }
      if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
        alert('Accès au microphone refusé. Vérifiez les permissions de votre navigateur.');
        recordingRef.current = false;
        recogRef.current = null;
        interimRef.current = '';
        setInterimText('');
        setRecording(false);
      }
      // Other errors are non-fatal — onend fires next and handles any restart.
    };

    r.onend = () => {
      if (recogSessionId.current !== myId) return; // stale session, ignore
      recogRef.current = null;
      // Arrêt sans « final » pour la fin de phrase (iOS au redémarrage auto, Chrome au relâcher) :
      // on valide le provisoire au lieu de le perdre ; un renvoi ultérieur sera dédoublonné.
      if (interimRef.current) { commitDictation(interimRef.current); interimRef.current = ''; }
      setInterimText('');
      // Le moteur s'arrête en boucle sans jamais capter le micro → il ne marche pas sur ce téléphone.
      if (recordingRef.current && !heard && ++deadSrRef.current >= 3 && canRecordAudio()) {
        switchToAiDictation();
        return;
      }
      if (recordingRef.current) {
        restartTimer.current = setTimeout(doRecognize, 150);
        return;
      }
      clearTimeout(stopTimer.current);
      setRecording(false);
    };

    try { r.start(); recogRef.current = r; }
    catch { recordingRef.current = false; setRecording(false); }
  }, [commitDictation]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── DICTÉE PAR L'IA (Firefox, téléphones sans reconnaissance vocale qui marche) ──
  // La voix est enregistrée pendant l'appui puis transcrite par l'IA au relâchement.
  const beginAiRecording = async () => {
    setAiPhase('recording');
    setMicReady(false);
    try {
      const ctl = await startAiDictation({
        onChunk: (txt) => { textareaRef.current?.resetTyping?.(); commitDictation(txt); },
        onState: (st) => setAiPhase(st === 'idle' ? null : st),
        onError: (msg) => setAiNote(`Dictée IA : ${msg}. Réessayez.`),
      });
      if (!recordingRef.current) { ctl.stop(); return; } // relâché avant que le micro soit prêt
      aiCtlRef.current = ctl;
      setMicReady(true);
    } catch (e) {
      recordingRef.current = false;
      setRecording(false); setAiPhase(null); setMicReady(false);
      alert(e?.name === 'NotAllowedError' ? 'Accès au microphone refusé. Vérifiez les permissions de votre navigateur.' : 'Micro indisponible sur cet appareil.');
    }
  };
  function switchToAiDictation() {
    markBrowserDictationBroken();
    recogSessionId.current++;
    clearTimeout(restartTimer.current);
    try { recogRef.current?.abort(); } catch { /* déjà arrêtée */ }
    recogRef.current = null;
    if (interimRef.current) { commitDictation(interimRef.current); interimRef.current = ''; }
    setInterimText('');
    setAiNote('La dictée du téléphone ne répond pas : l\'IA prend le relais (le texte s\'écrit au relâchement).');
    if (recordingRef.current) beginAiRecording();
    else setRecording(false);
  }

  const startDictaphone = () => {
    const engine = currentEngine();
    if (engine === 'none') { alert('Dictée non disponible sur ce navigateur.'); return; }
    if (aiCtlRef.current) { aiCtlRef.current.stop(); aiCtlRef.current = null; }
    if (engine === 'ai') {
      recordingRef.current = true;
      sessionFirst.current = true;
      lastCommitted.current = '';
      sessionText.current = '';
      setInterimText('');
      setRecording(true);
      textareaRef.current?.resetTyping?.();
      beginAiRecording();
      return;
    }
    deadSrRef.current = 0;
    clearTimeout(stopTimer.current);
    // Relâché puis ré-appuyé vite : l'ancienne écoute (en train de finir) est close proprement.
    if (recogRef.current) {
      if (interimRef.current) commitDictation(interimRef.current);
      recogSessionId.current++;
      try { recogRef.current.abort(); } catch { /* déjà arrêtée */ }
      recogRef.current = null;
    }
    recordingRef.current = true;
    sessionFirst.current = true;
    lastCommitted.current = '';
    sessionText.current = '';
    interimRef.current = '';
    setInterimText('');
    setMicReady(false);
    setRecording(true);
    textareaRef.current?.resetTyping?.(); // évite que isTyping bloque la synchro DOM pendant la dictée
    doRecognize();
  };

  const stopDictaphone = () => {
    if (aiPhase || aiCtlRef.current) { // dictée par l'IA : on transcrit ce qui a été dit
      recordingRef.current = false;
      setRecording(false);
      setMicReady(false);
      const c = aiCtlRef.current; aiCtlRef.current = null;
      c?.stop();
      return;
    }
    recordingRef.current = false;
    clearTimeout(restartTimer.current);
    setRecording(false);   // feedback immédiat — pas d'attente de onend
    setMicReady(false);
    const r = recogRef.current;
    if (!r) { setInterimText(''); return; }
    r.stop(); // délivre normalement le dernier mot via onresult (« final »)
    // Pas de « final » dans STOP_WAIT_MS → on valide le provisoire et on clôt (réactivité).
    const sid = recogSessionId.current;
    clearTimeout(stopTimer.current);
    stopTimer.current = setTimeout(() => {
      if (recogSessionId.current !== sid) return;
      recogSessionId.current++; // les événements tardifs de cette écoute seront ignorés
      if (interimRef.current) commitDictation(interimRef.current);
      interimRef.current = '';
      setInterimText('');
      try { r.abort(); } catch { /* déjà arrêtée */ }
      if (recogRef.current === r) recogRef.current = null;
    }, STOP_WAIT_MS);
  };

  // Construit des segments diff avec corrections individuellement toggleables
  const toggleFix = (id) => setSpellDiff(d => ({
    ...d,
    segments: d.segments.map(s => s.type === 'fix' && s.id === id ? { ...s, active: !s.active } : s),
  }));

  const applyDiff = (all = false) => {
    const segs = all ? spellDiff.segments.map(s => s.type === 'fix' ? { ...s, active: true } : s) : spellDiff.segments;
    // Application À LA POSITION EXACTE de chaque correction (retour Thomas : « la correction ne
    // s'est pas appliquée »). L'ancienne méthode corrigeait la 1re occurrence du mot dans tout
    // le texte (mauvaise phrase) et ignorait les insertions ; elle ne sert plus que de repli si
    // l'alignement texte ↔ HTML échoue (texte modifié entre-temps).
    let result = applyFixesAtPositions(form.commentaire, spellDiff.original || '', segs);
    if (result == null) {
      result = form.commentaire;
      for (const seg of segs) {
        if (seg.type !== 'fix' || !seg.active || !seg.del) continue;
        result = patchHtmlText(result, seg.del, seg.add);
      }
    }
    setForm(f => ({ ...f, commentaire: result }));
    setSpellDiff(null);
    bumpSync();
  };

  const fixSpelling = async () => {
    if (!form.commentaire?.trim() || correcting) return;
    setCorrecting(true);
    setSpellError('');
    setSpellDiff(null);
    try {
      const plain = htmlToPlain(form.commentaire);
      // Texte LONG (retour Thomas : « mes textes sont trop longs ») : on le corrige PAR MORCEAUX
      // (~3000 caractères, coupés entre paragraphes / fins de phrase) puis on recolle. Chaque
      // réponse reste ainsi loin de la limite de sortie du modèle. Texte court = 1 seul appel,
      // comme avant. Le diff ci-dessous porte toujours sur le texte ENTIER.
      const SPELL_SYSTEM = 'Tu es un correcteur orthographique et grammatical français, relecteur de rapports d\'ingénieur structure. Relis TOUT le texte, du premier au dernier mot, et corrige TOUTES les fautes : orthographe, grammaire, accords (genre, nombre, participes), conjugaison, ponctuation évidente, doubles espaces. Corrige aussi les fautes de frappe évidentes : lettres manquantes, en trop ou inversées (ex. « ddu » → « du », « tirantss » → « tirants », « de u mur » → « d\'un mur ») et ajoute un petit mot manquant quand la phrase est clairement incorrecte sans lui (ex. « la présence plusieurs fissures » → « la présence de plusieurs fissures »). En revanche : ne reformule pas, ne résume pas, ne coupe rien, ne change ni le sens, ni l\'ordre des idées, ni le vocabulaire technique, ni les retours à la ligne, ni les puces, ni le style des apostrophes et guillemets. N\'introduis JAMAIS de tiret cadratin ni demi-cadratin (les caractères « — » et « – »). Réponds UNIQUEMENT avec le texte intégral corrigé, sans guillemets ni explication.';
      const correctChunk = async (chunk, k) => {
        if (!chunk.trim()) return chunk;
        const once = async () => {
          const d = await callAIProxy({
            // 1 « feature » par morceau : l'anti-rafale client (15 s par feature) ne bloque pas les morceaux.
            feature: k === 0 ? 'spell-correction' : `spell-correction-${k}`,
            model: 'gemini-3.6-flash',
            // Réflexion BORNÉE (plus fiable sur accords / mots manquants qu'une réponse « à froid ») +
            // marge de sortie suffisante pour renvoyer le texte INTÉGRAL après réflexion.
            thinkingBudget: 1024,
            max_tokens: 4096,
            system: SPELL_SYSTEM,
            messages: [{ role: 'user', content: chunk }],
            // Action à la demande : anti-rafale court, et on ATTEND au lieu d'échouer « Attends 12s »
            // (retour Thomas 20/10 : « des fois l'IA de correction plante »).
            _throttleMs: 2000, _waitOk: true,
          });
          // Réponse COUPÉE par la limite de longueur → on refuse : sinon la fin manquante apparaîtrait
          // comme « à supprimer » dans le diff et pourrait effacer la fin du commentaire.
          if (d._finish === 'MAX_TOKENS' || d.stop_reason === 'max_tokens') throw new Error('Réponse IA coupée — réessaie');
          const raw = d.content?.[0]?.text?.trim();
          if (!raw) throw new Error('Réponse vide du modèle');
          // Une correction ne raccourcit quasiment jamais un texte : en dessous de 85 % → réponse tronquée.
          if (raw.length < Math.floor(chunk.trim().length * 0.85)) throw new Error('Réponse IA tronquée — réessaie');
          // On remet les blancs de début/fin d'origine (la réponse est « trim ») : le diff ne doit
          // porter QUE sur les vraies corrections, et les segments doivent recomposer le texte exact.
          return chunk.match(/^\s*/)[0] + raw + chunk.match(/\s*$/)[0];
        };
        // Erreurs passagères (surcharge Gemini, réseau mobile, réponse vide/coupée) : jusqu'à 3 essais
        // par morceau, avec une courte pause, tant qu'il reste du temps (pas d'attente sans fin).
        const t0 = Date.now();
        for (let attempt = 1; ; attempt++) {
          try { return await once(); }
          catch (e) {
            if (attempt >= 3 || Date.now() - t0 > 45000 || /\((401|403)\)|Clé API/.test(e.message || '')) throw e;
            await new Promise(r => setTimeout(r, attempt * 1500));
          }
        }
      };
      const chunks = chunkForCorrection(plain);
      const correctedChunks = await mapLimit(chunks, 3, correctChunk);
      // Diff MORCEAU PAR MORCEAU : un diff unique sur un long texte saturait la mémoire (plantage).
      const segments = diffChunks(chunks, correctedChunks);
      // Filet : un diff qui se TERMINE par la suppression d'un long passage = réponse tronquée.
      const lastFix = [...segments].reverse().find(s => s.type === 'fix' || (s.type === 'eq' && s.text.trim()));
      if (lastFix?.type === 'fix' && !lastFix.add.trim() && lastFix.del.trim().length > 30)
        throw new Error('Réponse IA incomplète — réessaie');
      if (!segments.some(s => s.type === 'fix')) {
        setSpellError('Aucune faute détectée ✓');
      } else {
        setSpellDiff({ original: plain, segments });
      }
    } catch (e) {
      setSpellError(e.message || 'Erreur IA');
      logEvent('spell.fail', { msg: String(e.message || e).slice(0, 200), len: (form.commentaire || '').length });
    }
    setCorrecting(false);
  };

  // ── SUPER BOUTON : un seul geste. Champ vide → génère un commentaire structure (photos +
  //    intitulé). Texte présent → corrige + reformule + enrichit (points de vigilance structure),
  //    tout en suggestions à valider une par une. Photos envoyées au modèle (vision). ──────────
  const ameliorer = async () => {
    if (improving) return;
    const runId = ++improveRunRef.current; // les réponses d'un lancement précédent sont ignorées
    setImproving(true);
    setImproveErr(''); setImproveList(null); setImproveApplied(new Set()); setGenProposal(null); setSpellDiff(null); setRewrite(null); setVigilanceLoading(false); vigilanceAddedRef.current = false;
    try {
      const plain = htmlToPlain(form.commentaire || '');
      const titre = (form.titre || '').slice(0, 300);

      // CAS 1 — champ vide : génération d'un commentaire structure. Les PHOTOS sont indispensables
      // ici (l'IA décrit ce qu'elle voit) → on ne les charge/n'envoie QUE dans ce cas.
      if (!plain.trim()) {
        const imgs = (await Promise.all((form.photos || []).filter(p => p.data).slice(0, 4).map(p => photoToImageBlock(p.data)))).filter(Boolean);
        const content = [...imgs, { type: 'text', text: `Intitulé de l'observation : "${titre || '(non renseigné)'}".\nRédige le commentaire d'observation structure.` }];
        const d = await callAIProxy({ feature: 'obs-generer', model: 'claude-sonnet-4-6', max_tokens: 1500, system: PROMPT_GENERER, messages: [{ role: 'user', content }], _waitOk: true });
        const text = (d.content?.[0]?.text || '').trim();
        if (!text) throw new Error('Réponse vide du modèle');
        setGenProposal(text);
        setImproving(false);
        return;
      }

      // CAS 2 — texte présent. DEUX analyses EN PARALLÈLE (demande Thomas, pour la vitesse) :
      //   (a) TEXTE (rapide, sans photos) → ortho (diff) + reformulations (cartes), affiché tout de suite ;
      //   (b) PHOTOS (en parallèle) → points « à vérifier », ajoutés dès qu'ils arrivent.
      const content = `Intitulé : "${titre}".\nTexte de l'observation à analyser :\n${plain}`;
      // Analyse PHOTOS uniquement sur Claude / Gemini Pro (demande Thomas). Sur Gemini FLASH (défaut)
      // = texte seul (fautes + reformulations) → rapide et économe en quota.
      const engine = getAIProvider();
      const usePhotos = engine !== 'gemini-flash';

      // (b) Analyse PHOTOS lancée SANS attendre (hors chemin critique) — seulement si le moteur le permet.
      const photoRows = usePhotos ? (form.photos || []).filter(p => p.data).slice(0, 4) : [];
      if (photoRows.length) {
        setVigilanceLoading(true);
        (async () => {
          try {
            const imgs = (await Promise.all(photoRows.map(p => photoToImageBlock(p.data)))).filter(Boolean);
            if (!imgs.length) return;
            const dv = await callAIProxy({ feature: 'obs-vigilance', model: 'claude-sonnet-4-6', max_tokens: 1500, json: true, system: PROMPT_VIGILANCE, messages: [{ role: 'user', content: [...imgs, { type: 'text', text: content }] }], _waitOk: true, _throttleMs: 1500 });
            const rawv = dv.content?.[0]?.text?.trim() || '';
            let ov; try { ov = JSON.parse((rawv.match(/\{[\s\S]*\}/) || [''])[0]); } catch { return; }
            const cards = [];
            for (const a of (ov?.ajouts || [])) {
              if (a && typeof a.texte === 'string' && a.texte.trim())
                cards.push({ kind: 'ajout', apres: (typeof a.apres === 'string' && !/\n/.test(a.apres) && _normMatch(plain).includes(_normMatch(a.apres))) ? a.apres : '', texte: a.texte.trim(), certitude: a.certitude || 'à vérifier', raison: a.raison || '' });
            }
            if (cards.length) {
              vigilanceAddedRef.current = true;
              // N'efface QUE « Rien à améliorer » : une vraie erreur de l'analyse du texte reste
              // visible (avant, elle disparaissait → « ça ne reformule plus », sans explication).
              setImproveErr(e => (e === 'Rien à améliorer ✓' ? NO_REWRITE_MSG : e));
              setImproveList(prev => {
                const seen = new Set((prev || []).filter(x => x.kind === 'ajout').map(x => x.texte));
                return [...(prev || []), ...cards.filter(c => !seen.has(c.texte))];
              });
            }
          } catch { /* silencieux : les photos sont un bonus, elles ne doivent jamais bloquer */ }
        })().finally(() => setVigilanceLoading(false));
      }

      // (c) VERSION RÉÉCRITE — en parallèle, jamais bloquante. UN nouvel essai automatique si la
      // réponse est inexploitable ou en erreur (retour Thomas 23/11 : « indisponible » par
      // intermittence, alors qu'un 2e clic marchait). Anti-rafale court (relance sans attente de 15 s).
      const numbered = numberLines(plain);
      const askRewrite = (throttle) => callAIProxy({ feature: 'obs-reecrire', model: 'claude-sonnet-4-6', max_tokens: 4096, ...(engine === 'gemini-pro' ? { thinkingBudget: 1024 } : {}), system: PROMPT_REECRIRE, messages: [{ role: 'user', content: `Intitulé : "${titre}".\nTexte à réécrire, ligne par ligne :\n${numbered.text}` }], _waitOk: true, _throttleMs: throttle })
        .then(dr => {
          const rewritten = parseNumbered(dr.content?.[0]?.text || '', plain);
          if (rewritten == null) return { err: 'format', finish: dr._finish || null };
          const segs = buildRewriteSegments(plain, rewritten); // null = rien à reformuler
          if (!segs) {
            // Trace (retour Thomas 24/11 : « ça n'améliore plus ») : l'IA a-t-elle renvoyé le texte
            // tel quel, ou des changements jugés purement typographiques ? (compteurs, sans texte)
            const a = plain.split('\n'), b = rewritten.split('\n');
            logEvent('rewrite.none', { engine, lines: a.filter(l => l.trim()).length, rawChanged: a.filter((l, k) => l !== b[k]).length, outLen: (dr.content?.[0]?.text || '').length, len: plain.length, finish: dr._finish || null });
          }
          return { segs };
        })
        .catch(e => ({ err: 'call', msg: String(e?.message || e).slice(0, 160) }));
      const rewriteP = askRewrite(1500).then(async r1 => {
        if (!r1.err) return r1;
        await new Promise(res => setTimeout(res, 700));
        const r2 = await askRewrite(0);
        if (r2.err) logEvent('rewrite.fail', { engine, first: r1, second: r2, len: plain.length });
        return r2;
      });

      // (a) Analyse TEXTE (points « à vérifier » déduits du texte) — en parallèle, NON bloquante :
      // la version reformulée s'affiche dès qu'elle arrive, les ajouts suivent.
      const aP = callAIProxy({ feature: 'obs-ameliorer', model: 'claude-sonnet-4-6', max_tokens: 4096, ...(engine === 'gemini-pro' ? { thinkingBudget: 1024 } : {}), json: true, system: PROMPT_AMELIORER, messages: [{ role: 'user', content }], _waitOk: true, _throttleMs: 1500 })
        .then(d => parseLooseJson(d.content?.[0]?.text?.trim() || '', ['corrections', 'reformulations', 'ajouts']).obj || null)
        .catch(() => null);

      const rwRes = await rewriteP;
      if (runId !== improveRunRef.current) return; // relancé entre-temps
      const rwFailed = !!rwRes.err;
      const rwSegs = rwFailed ? null : rwRes.segs;
      if (rwSegs) setRewrite({ original: plain, segments: rwSegs });
      setImproving(false); // le bouton redevient disponible ; les ajouts arrivent ensuite

      const obj = await aP;
      if (runId !== improveRunRef.current) return;
      const hasOrtho = false; // orthographe : bouton « Corriger » (deux boutons, demande Thomas 23/11)
      const unified = [];
      // (Cartes « Reformulation » à 2 variantes retirées — retour Thomas 23/11 : la version réécrite les remplace.)
      for (const a of (obj?.ajouts || [])) {
        if (a && typeof a.texte === 'string' && a.texte.trim())
          unified.push({ kind: 'ajout', apres: (typeof a.apres === 'string' && !/\n/.test(a.apres) && _normMatch(plain).includes(_normMatch(a.apres))) ? a.apres : '', texte: a.texte.trim(), certitude: a.certitude || 'à vérifier', raison: a.raison || '' });
      }
      if (unified.length) setImproveList(prev => [...unified, ...(prev || [])]);
      if (rwFailed) setImproveErr('Reformulation indisponible pour l\'instant : réessaie');
      else if (!rwSegs && (unified.length || vigilanceAddedRef.current)) setImproveErr(NO_REWRITE_MSG);
      else if (!unified.length && !hasOrtho && !rwSegs && !vigilanceAddedRef.current) setImproveErr('Rien à améliorer ✓');
      return;
    } catch (e) { setImproveErr(e.message || 'Erreur IA'); }
    setImproving(false);
  };

  // Version réécrite : applique les passages acceptés (les passages gardés restent tels quels).
  const applyRewrite = () => {
    if (!rewrite) return;
    const finalPlain = composeRewrite(rewrite.segments);
    const out = applyRewriteToHtml(form.commentaire || '', rewrite.original, finalPlain, { toPlain: htmlToPlain, patchLine: patchHtmlText });
    // Diagnostic (retour Thomas 23/11 : « quand je valide, ça n'apporte pas les changements ») :
    // trace dans les journaux Vercel, sans le texte (longueurs et compteurs seulement).
    const fixes = rewrite.segments.filter(sg => sg.type === 'fix');
    logEvent('rewrite.apply', { ok: out != null, changed: out != null && out !== (form.commentaire || ''), fixes: fixes.length, active: fixes.filter(sg => sg.active !== false).length,
      len: (form.commentaire || '').length, plainSame: htmlToPlain(form.commentaire || '') === rewrite.original, item: form.id || null });
    if (out == null) { setImproveErr('Le texte a changé entre-temps : relance « Améliorer avec l\'IA »'); setRewrite(null); return; }
    setForm(f => ({ ...f, commentaire: out }));
    setRewrite(null);
    bumpSync();
    // Le texte appliqué est-il toujours là ? (trace sans contenu : seulement oui / non + tailles)
    const want = htmlToPlain(out).replace(/\s+/g, ' ').trim();
    lastRewriteRef.current = { plain: want, at: Date.now() };
    const check = (ms) => setTimeout(() => {
      const cur = htmlToPlain(formRef.current?.commentaire || '').replace(/\s+/g, ' ').trim();
      const ed = textareaRef.current?.getEditor?.();
      const shown = ed ? (ed.innerText || '').replace(/\s+/g, ' ').trim() : null;
      logEvent('rewrite.check', { item: form.id || null, ms, kept: cur === want, shown: shown == null ? null : shown === want, len: want.length, curLen: cur.length, live: !!liveRef.current });
    }, ms);
    check(3000); check(15000);
  };
  const toggleRewrite = (id) => setRewrite(r => (r ? { ...r, segments: r.segments.map(s => (s.type === 'fix' && s.id === id ? { ...s, active: !s.active } : s)) } : r));
  const setAllRewrite = (on) => setRewrite(r => (r ? { ...r, segments: r.segments.map(s => (s.type === 'fix' ? { ...s, active: on } : s)) } : r));

  const applyImprove = (idx, prop) => {
    const seg = improveList?.[idx];
    if (!seg || improveApplied.has(idx)) return;
    setForm(f => ({
      ...f,
      commentaire: seg.kind === 'ajout'
        ? insertAfterHtml(f.commentaire, seg.apres, prop)
        : patchHtmlText(f.commentaire, seg.extrait, prop),
    }));
    setImproveApplied(prev => new Set([...prev, idx]));
    bumpSync();
  };

  // Champ vide → applique le commentaire généré (chaque ligne = une puce/paragraphe propre).
  const useGenProposal = () => {
    if (!genProposal) return;
    const esc = (l) => l.replace(/[<>&]/g, s => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[s]));
    const html = genProposal.split('\n').map(l => l.trim()).filter(Boolean).map(l => `<div>${esc(l)}</div>`).join('');
    setForm(f => ({ ...f, commentaire: (f.commentaire && f.commentaire.trim()) ? f.commentaire + html : html }));
    setGenProposal(null);
    bumpSync();
  };

  const compressPhoto = (file) => new Promise(res => {
    const r = new FileReader();
    r.onerror = () => res(null);
    r.onload = ev => {
      // Repli : si l'image ne peut pas être décodée/ré-encodée (HEIC sur navigateur sans
      // support, image partiellement corrompue…), on garde l'ORIGINAL non compressé plutôt
      // que de perdre la photo. Plus lourd, mais zéro perte — le pipeline downscale au besoin.
      const fallback = () => res({ data: ev.target.result, name: file.name });
      const img = new Image();
      img.onerror = fallback;
      img.onload = () => {
        try {
          // Résolution + qualité selon le réglage « Qualité photo » des Paramètres (défaut = normale).
          const { max: MAX, q: QUAL } = getPhotoQualityParams();
          let { width, height } = img;
          if (width > MAX || height > MAX) {
            if (width > height) { height = Math.round(height * MAX / width); width = MAX; }
            else { width = Math.round(width * MAX / height); height = MAX; }
          }
          const canvas = document.createElement('canvas');
          canvas.width = width; canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) { fallback(); return; }
          ctx.drawImage(img, 0, 0, width, height);
          // Try WebP first; iOS < 17 falls back to PNG which is much larger than JPEG
          let dataUrl = canvas.toDataURL('image/webp', QUAL);
          let ext = 'webp';
          if (!dataUrl.startsWith('data:image/webp')) {
            dataUrl = canvas.toDataURL('image/jpeg', QUAL);
            ext = 'jpg';
          }
          const name = file.name.replace(/\.[^.]+$/, '.' + ext);
          res({ data: dataUrl, name });
        } catch { fallback(); }
      };
      img.src = ev.target.result;
    };
    r.readAsDataURL(file);
  });

  const autoSaveToDevice = ({ data, name }) => {
    try {
      const a = document.createElement('a');
      a.href = data;
      a.download = name || `chantier_${Date.now()}.jpg`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } catch { /* ignore */ }
  };

  // Enregistrer TOUTES les photos de l'observation dans le téléphone (demande Thomas : filet type
  // « pellicule Android »). iOS interdit l'écriture SILENCIEUSE dans Photos → on passe par la feuille
  // de partage native (« Enregistrer N images » = 1 seul geste pour tout). Android/PC : téléchargement.
  const [savingPhone, setSavingPhone] = useState(false);
  const saveAllPhotosToDevice = async () => {
    const photos = (form.photos || []).filter(p => p.data || p.annotated);
    if (!photos.length || savingPhone) return;
    setSavingPhone(true);
    try {
      const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
      const isAndroid = /Android/i.test(navigator.userAgent);
      const canShare = typeof navigator.share === 'function' && typeof navigator.canShare === 'function';
      if (isAndroid) {
        // Android : noms UNIQUES (lib/deviceCamera.js) → plus de « Télécharger à nouveau ? ».
        for (const ph of photos) {
          try { const blob = await fetch(photoShownSrc(ph)).then(r => r.blob()); autoCopyToPhone(blob, projetNom); } catch { /* photo suivante */ }
        }
      } else if (isIOS && canShare) {
        const files = await Promise.all(photos.map(async (ph, i) => {
          const src = photoShownSrc(ph);
          const blob = await fetch(src).then(r => r.blob());
          return new File([blob], ph.name || `photo_${i + 1}.jpg`, { type: blob.type || 'image/jpeg' });
        }));
        if (navigator.canShare({ files })) { await navigator.share({ files }); }
        else { for (const f of files) { try { if (navigator.canShare({ files: [f] })) await navigator.share({ files: [f] }); } catch { /* annulé */ } } }
      } else {
        photos.forEach((ph, i) => autoSaveToDevice({ data: photoShownSrc(ph), name: ph.name || `photo_${i + 1}.jpg` }));
      }
    } catch { /* annulé par l'utilisateur ou non supporté */ }
    finally { setSavingPhone(false); }
  };

  // Repérage de la photo qu'on vient de prendre (plan de l'observation, sinon de la zone).
  const schedulePlacement = (next, idx, photoId, force = false) => {
    if (!force && !placeOnRef.current) return; // repérage coupé (tuile de la visite) : photo simplement ajoutée
    if ((next.plans || []).length > 0) {
      const counts = next.plans.map(pl => (pl.planAnnotations?.paths || []).filter(a => a.type === 'viewpoint').length);
      const planIdx = counts.indexOf(Math.max(...counts)); // le plan où l'on repère déjà le plus
      setTimeout(() => { setPlacePhotoIdx(idx); setAnnotatingPlanIdx(Math.max(0, planIdx)); }, 0);
    } else if (onPlaceOnZonePlan) {
      // Pas de plan sur l'observation → plan de la ZONE (ou du groupe au-dessus), puis retour ici.
      setTimeout(() => onPlaceOnZonePlan(next, photoId), 0);
    }
  };

  // opts.noPlace : photo prise dans le viseur intégré (rafale) → le repérage attend « Terminé ».
  // → Promise des photos ajoutées (avec leur _id).
  const readFiles = (files, fromCamera = false, opts = {}) => {
    const filtered = Array.from(files).filter(f => {
      if (f.size > 25 * 1024 * 1024) { alert(`"${f.name}" est trop volumineux (max 25 Mo)`); return false; }
      return true;
    });
    if (!filtered.length) return Promise.resolve([]);
    setCompressing(true);
    // Copie dans le téléphone (Android : téléchargement automatique, nom unique, photo D'ORIGINE en
    // JPG ; iPhone : impossible sans geste → bouton « Enreg. » ; PC : rien) — lib/deviceCamera.js.
    if (fromCamera && getGalleryCopy()) filtered.forEach(f => autoCopyToPhone(f, projetNom));
    if (fromCamera) setShotTaken(true);
    return Promise.all(filtered.map(compressPhoto))
      .then(done => {
        // _id : identifiant STABLE de la ligne photo en DB, attribué dès la création.
        // INDISPENSABLE : processPhotosForItem (storage.js) fait `id: ph._id ?? ... ?? randomUUID()`.
        // Sans _id local, chaque saveRemote (~5s) régénérait un UUID neuf → une nouvelle ligne
        // upsertée à chaque cycle → photos dédoublées à l'infini. Même pattern que la
        // duplication d'observation (VisitesScreen.jsx). L'hydratation matche justement par _id.
        // _uploadId : handle d'upload anticipé (file photoUploadQueue) — la photo part vers
        // Storage immédiatement ; saveRemote réutilise le chemin déjà uploadé. Rôle distinct du _id.
        const valid = done.filter(Boolean).map(ph => ({ ...ph, _id: crypto.randomUUID(), _uploadId: crypto.randomUUID() }));
        if (valid.length < done.length) {
          alert(`${done.length - valid.length} photo(s) n'ont pas pu être traitées. Réessayez ou choisissez un autre fichier.`);
        }
        if (projetId) {
          valid.forEach(ph => enqueuePhotoUpload({
            uploadId: ph._uploadId, projetNom, projetId, itemId: form.id, name: ph.name, dataUrl: ph.data,
          }));
        }
        setForm(prev => {
          // REPÉRAGE EN DIRECT (retour Thomas 27/10) : photo prise à l'appareil + l'observation a
          // un plan → le plan s'ouvre pour poser le repère de la photo, puis on revient ici.
          const next = { ...prev, photos: [...prev.photos, ...valid] };
          if (fromCamera && valid.length === 1 && !opts.noPlace) schedulePlacement(next, prev.photos.length, valid[0]._id);
          return next;
        });
        if (fromCamera) {
          valid.forEach(ph => uploadToDrive({ ...ph, projetNom, projetNum: getAffaireNum(projetId), visiteLabel, visiteDate, ingenieur }));
        }
        return valid;
      })
      .finally(() => setCompressing(false));
  };

  // ── VISEUR PHOTO INTÉGRÉ (CameraCapture) — identique sur tous les téléphones ──
  const openNativeCamera = () => { setCameraOpen(false); if (camRef.current) { camRef.current.value = ''; camRef.current.click(); } };
  const onCameraShot = (file) => {
    lastShotRef.current = readFiles([file], true, { noPlace: true })
      .then(v => { const id = v?.[0]?._id || null; if (id) sessionShotsRef.current.push(id); return id; })
      .catch(() => null);
  };
  // « 📍 Placer » dans le viseur : la DERNIÈRE photo est posée sur le plan (même si le repérage auto
  // est coupé : c'est une demande explicite), puis le viseur se rouvre → on reste en rafale.
  const onCameraPlace = async () => {
    const id = await (lastShotRef.current || Promise.resolve(null));
    setCameraOpen(false);
    cameraCloseRef.current = null;
    sessionShotsRef.current = [];
    if (!id) return;
    reopenAfterPlaceRef.current = true;
    markReopenCamera(); // repérage sur le plan de ZONE : l'observation est fermée puis rouverte
    setTimeout(() => setForm(prev => {
      const idx = (prev.photos || []).findIndex(p => p._id === id);
      if (idx >= 0) schedulePlacement(prev, idx, id, true);
      return prev;
    }), 0);
  };
  const onCameraClose = () => {
    setCameraOpen(false);
    cameraCloseRef.current = null;
    // Une seule photo prise → repérage sur le plan comme avant ; une rafale → pas de repérage auto.
    const ids = sessionShotsRef.current;
    sessionShotsRef.current = [];
    if (ids.length !== 1) return;
    const id = ids[0];
    // La photo peut finir d'être traitée juste après la fermeture → petit délai.
    setTimeout(() => setForm(prev => {
      const idx = (prev.photos || []).findIndex(p => p._id === id);
      if (idx >= 0) schedulePlacement(prev, idx, id);
      return prev;
    }), 300);
  };
  const openCamera = () => {
    requestOrientationAccess(); // iPhone : redresser les photos prises à l'horizontale
    // Téléphone : VISEUR DE L'APP (retour Thomas 16/11 : « pas de validation à chaque photo,
    // l'appareil reste ouvert, un bouton pour fermer » — impossible avec l'appareil du téléphone,
    // qui fait valider puis se ferme). Zoom / grand angle dans le viseur ; bouton « Appareil photo
    // du téléphone » dedans pour une photo native. PC / sans caméra → sélecteur de fichier.
    if (!getUseAppCamera() || !platformOf().isMobile || !navigator.mediaDevices?.getUserMedia) { openNativeCamera(); return; }
    sessionShotsRef.current = [];
    cameraCloseRef.current = onCameraClose;
    setCameraOpen(true);
  };
  openCameraRef.current = openCamera;


  // Annotateur d'une image COLLÉE du commentaire : on cuit le composite annoté, on l'upload,
  // puis on remplace src + data-cimg de l'image dans le HTML du commentaire.
  if (annotatingCommentImg) {
    return (
      <Annotator
        bgImage={annotatingCommentImg.src}
        savedPaths={[]}
        title="Annoter l'image"
        onClose={() => setAnnotatingCommentImg(null)}
        onSave={async (paths, exported) => {
          const oldPath = annotatingCommentImg.path;
          setAnnotatingCommentImg(null);
          if (!exported) { logEvent('comment.annot', { step: 'no-exported' }); return; }
          const newPath = await uploadCommentImage(exported, form.id);
          if (!newPath) { logEvent('comment.annot', { step: 'upload-failed' }); return; }
          const map = await signCommentPaths([newPath]);
          const url = map[newPath];
          if (!url) { logEvent('comment.annot', { step: 'sign-failed', newPath }); return; }
          setForm(f => {
            try {
              const doc = new DOMParser().parseFromString(f.commentaire || '', 'text/html');
              const img = doc.querySelector(`img[data-cimg="${oldPath}"]`);
              logEvent('comment.annot', { step: img ? 'applied' : 'img-not-found', oldPath, newPath });
              if (!img) return f;
              img.setAttribute('src', url);
              img.setAttribute('data-cimg', newPath);
              return { ...f, commentaire: doc.body.innerHTML };
            } catch (e) { logEvent('comment.annot', { step: 'parse-error', msg: String(e?.message || e) }); return f; }
          });
          bumpSync();
        }}
      />
    );
  }

  if (annotatingPhotoIdx !== null) {
    const ph = form.photos[annotatingPhotoIdx];
    const total = form.photos.length;
    // Applique les annotations en cours à la photo courante SANS fermer (avant de naviguer).
    const applyCurrentAnnotation = () => {
      const a = annotatorRef.current?.getAnnotation?.();
      if (!a) return;
      setPhotoAnnotPref(ph?._id, { annotW: a.annotW, annotH: a.annotH, annotSizeScale: a.annotSizeScale });
      if (a.reportCrop) setPhotoPref(ph?._id, a.reportCrop); // cadre du rapport déplacé
      setForm(f => ({
        ...f,
        photos: f.photos.map((p, i) => i === annotatingPhotoIdx ? { ...p, annotations: a.paths, annotated: a.annotated, annotW: a.annotW, annotH: a.annotH, annotSizeScale: a.annotSizeScale ?? null, ...(a.reportCrop || {}) } : p),
      }));
    };
    const goToPhoto = (newIdx) => {
      if (newIdx < 0 || newIdx >= total || newIdx === annotatingPhotoIdx) return;
      applyCurrentAnnotation(); // sauve l'annotation en cours → zéro perte
      setAnnotatingPhotoIdx(newIdx);
    };
    return (
      <Annotator
        ref={annotatorRef}
        bgImage={ph?.data}
        savedPaths={ph?.annotations || []}
        reportFrame={ph ? { orient: ph.orient, cropX: ph.cropX, cropY: ph.cropY, cropZoom: ph.cropZoom, fit: !!ph.cropFit } : null}
        onSave={(paths, exported, dims) => {
          setPhotoAnnotPref(ph?._id, { annotW: dims?.w, annotH: dims?.h, annotSizeScale: dims?.annotSizeScale });
          if (dims?.reportCrop) setPhotoPref(ph?._id, dims.reportCrop); // cadre du rapport déplacé
          setForm(f => ({
            ...f,
            photos: f.photos.map((p, i) => i === annotatingPhotoIdx ? { ...p, annotations: paths, annotated: exported, annotW: dims?.w, annotH: dims?.h, annotSizeScale: dims?.annotSizeScale ?? null, ...(dims?.reportCrop || {}) } : p),
          }));
          setAnnotatingPhotoIdx(null);
        }}
        onClose={() => setAnnotatingPhotoIdx(null)}
        onPrev={annotatingPhotoIdx > 0 ? () => goToPhoto(annotatingPhotoIdx - 1) : null}
        onNext={annotatingPhotoIdx < total - 1 ? () => goToPhoto(annotatingPhotoIdx + 1) : null}
        photoPosition={total > 1 ? `${annotatingPhotoIdx + 1} / ${total}` : null}
        onRotate={async (deg) => {
          // Pivoter la photo (PC) : nouvelle version de la photo (lib/photoRotate.js), même ligne.
          const np = await rotatePhoto(ph, deg, { projetNom, projetId, itemId: form.id });
          if (!np) { alert('Impossible de pivoter cette photo. Réessayez.'); return; }
          setForm(f => ({ ...f, photos: f.photos.map((p, i) => i === annotatingPhotoIdx ? np : p) }));
        }}
      />
    );
  }

  if (annotatingPlanIdx !== null) {
    const pl = form.plans[annotatingPlanIdx];
    const bg = planLibrary.find(p => p.id === pl?.planId)?.bg || null;
    // R2 : numéros déjà attribués aux photos de l'observation sur les AUTRES plans de
    // l'observation → la même photo posée ici reprend son numéro. Base de session = max global
    // + numéros figés sur les plans de l'observation (un nouveau marqueur ne réutilise rien).
    const planPhotoVpNums = new Map();
    let planSessionBase = vpBase;
    form.plans.forEach((p, i) => {
      for (const a of (p.planAnnotations?.paths || [])) {
        if (a.type !== 'viewpoint' || a.vpNum == null) continue;
        planSessionBase = Math.max(planSessionBase, a.vpNum);
        if (i !== annotatingPlanIdx && a.photoIdx != null && (a.originLocId == null || a.originLocId === form.id) && !planPhotoVpNums.has(a.photoIdx)) {
          planPhotoVpNums.set(a.photoIdx, a.vpNum);
        }
      }
    });
    return (
      <Annotator
        bgImage={bg}
        savedPaths={pl?.planAnnotations?.paths || []}
        photos={form.photos}
        locId={form.id ?? null}
        photoVpNums={planPhotoVpNums}
        // PC : supprimer une photo (doublon) directement depuis le plan (retour Thomas 30/11).
        onDeletePhoto={(ph) => {
          const k = photoKey(ph); if (k) removedPhotoKeysRef.current.add(k);
          setForm(f => ({ ...f, photos: (f.photos || []).filter(p => p !== ph) }));
        }}
        vpNumByPath={vpNumByPath}
        vpBase={planSessionBase}
        placePhotoIdx={placePhotoIdx}
        onSave={(paths, exported) => {
          setForm(f => ({
            ...f,
            plans: f.plans.map((p, i) => i === annotatingPlanIdx ? { ...p, planAnnotations: { paths, exported } } : p),
          }));
          setAnnotatingPlanIdx(null);
          setPlacePhotoIdx(null);
        }}
        onClose={() => { setAnnotatingPlanIdx(null); setPlacePhotoIdx(null); }}
      />
    );
  }

  if (showPlanPicker) {
    return (
      <div className="modal-overlay">
        <div className="modal-sheet" style={{ padding:20 }}>
          <div style={{ display:'flex', justifyContent:'space-between', marginBottom:16 }}>
            <p style={{ fontWeight:800, fontSize:15, color:DA.black, margin:0 }}>Ajouter un plan</p>
            <button onClick={() => setShowPlanPicker(false)} style={{ background:'none', border:'none', cursor:'pointer', color:DA.grayL }}><Ic n="x" s={20}/></button>
          </div>
          {planLibrary.length === 0 ? (
            <p style={{ color:DA.grayL, textAlign:'center', padding:24, fontSize:13 }}>Aucun plan dans la bibliothèque du projet</p>
          ) : planLibrary.map(pl => (
            <button key={pl.id} onClick={() => {
              setForm(f => ({ ...f, plans: [...f.plans, { id: crypto.randomUUID(), planId: pl.id, planBg: pl.bg || null, planAnnotations: null }] }));
              setShowPlanPicker(false);
            }} style={{ width:'100%', display:'flex', alignItems:'center', gap:10, padding:'10px 12px', border:`1px solid ${DA.border}`, borderRadius:10, background:'white', marginBottom:8, cursor:'pointer', textAlign:'left' }}>
              {pl.bg && <img src={pl.bg} alt="" style={{ width:56, height:36, objectFit:'cover', borderRadius:4, flexShrink:0 }}/>}
              <p style={{ fontSize:13, fontWeight:600, color:DA.black, margin:0 }}>{pl.nom || 'Plan sans nom'}</p>
            </button>
          ))}
        </div>
      </div>
    );
  }

  if (showPlan) return (
    <div style={{ position:'fixed',inset:0,background:'rgba(0,0,0,0.92)',zIndex:50,display:'flex',flexDirection:'column' }}>
      <div style={{ display:'flex',alignItems:'center',justifyContent:'space-between',padding:'12px 16px',background:DA.black,flexShrink:0 }}>
        <p style={{ fontWeight:600,color:'white',fontSize:13 }}>Plan de la zone</p>
        <div style={{ display:'flex',gap:8 }}>
          {planBg && (
            <button onClick={() => { setShowPlan(false); onOpenAnnot(form); }}
              style={{ background:DA.red,color:'white',border:'none',borderRadius:8,padding:'6px 12px',fontSize:12,fontWeight:600,display:'flex',alignItems:'center',gap:4,cursor:'pointer' }}>
              <Ic n="pen" s={12}/> Annoter
            </button>
          )}
          <button onClick={() => setShowPlan(false)} style={{ background:'none',border:`1px solid rgba(255,255,255,0.2)`,borderRadius:8,color:DA.grayL,width:34,height:34,display:'flex',alignItems:'center',justifyContent:'center',cursor:'pointer',flexShrink:0 }}><Ic n="x" s={18}/></button>
        </div>
      </div>
      <div style={{ flex:1,overflow:'auto',display:'flex',alignItems:'flex-start',justifyContent:'center',padding:8,background:'#1a1a1a' }}>
        {planBg
          ? <img src={planAnnotations?.exported || planBg} alt="plan" style={{ maxWidth:'100%',height:'auto' }}/>
          : <div style={{ color:DA.grayL,textAlign:'center',padding:48 }}><Ic n="map" s={40}/><p style={{ marginTop:12 }}>Aucun plan pour cette zone</p></div>
        }
      </div>
    </div>
  );

  const FMT_BTNS = [
    { label:'G', title:'Gras (Ctrl+B)',      cmd:'bold',           fw:800 },
    { label:'I', title:'Italique (Ctrl+I)',  cmd:'italic',         fi:'italic' },
    { label:'S', title:'Souligné (Ctrl+U)', cmd:'underline',      td:'underline' },
    { label:'S', title:'Barré',              cmd:'strikeThrough',  td:'line-through' },
    { label:'•', title:'Liste à puces',      cmd:'insertUnorderedList', fw:700, fs:16 },
  ];
  const ALIGN_BTNS = [
    { k:'left',    sym:'←', title:'Aligner à gauche' },
    { k:'center',  sym:'↔', title:'Centrer' },
    { k:'right',   sym:'→', title:'Aligner à droite' },
    { k:'justify', sym:'☰', title:'Justifier' },
  ];
  // Couleur du texte : sélectionner le texte puis taper une pastille (ou choisir la couleur
  // avant d'écrire). Palette courte alignée sur l'app (noir par défaut, rouge, orange, vert, bleu).
  const COLOR_SWATCHES = [
    { c:'#111111', t:'Noir (défaut)' },
    { c:'#DC2626', t:'Rouge' },
    { c:'#EA580C', t:'Orange' },
    { c:'#16A34A', t:'Vert' },
    { c:'#2563EB', t:'Bleu' },
  ];
  const applyColor = (color) => {
    const ed = textareaRef.current?.getEditor?.();
    try { document.execCommand('styleWithCSS', false, true); } catch { /* fallback <font> */ }
    document.execCommand('foreColor', false, color);
    try { document.execCommand('styleWithCSS', false, false); } catch { /* laisse G/I en balises normales */ }
    ed?.focus();
  };
  // Surlignage (fond) : demande Thibaud — MÊMES pastilles, un bouton en plus pour basculer en
  // mode « surligneur ». On applique un fond TRANSLUCIDE de la couleur (comme un vrai surligneur)
  // → le texte reste lisible. La pastille « noir/défaut » RETIRE le surlignage.
  // (hlMode est déclaré plus haut, avant le return conditionnel — cf. crash React #300.)
  const hexToHl = (hex) => {
    const m = /^#([0-9a-f]{6})$/i.exec(hex);
    if (!m) return hex;
    const n = parseInt(m[1], 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, 0.30)`;
  };
  const applyHighlight = (bg) => {
    const ed = textareaRef.current?.getEditor?.();
    try { document.execCommand('styleWithCSS', false, true); } catch { /* ok */ }
    // hiliteColor (Chrome/Firefox avec styleWithCSS) ; repli backColor si non supporté.
    let ok = false;
    try { ok = document.execCommand('hiliteColor', false, bg); } catch { /* ok */ }
    if (!ok) { try { document.execCommand('backColor', false, bg); } catch { /* ok */ } }
    try { document.execCommand('styleWithCSS', false, false); } catch { /* ok */ }
    ed?.focus();
  };
  // Clic sur une pastille : couleur du texte, OU surlignage si le mode surligneur est actif.
  const onSwatch = (c) => {
    if (!hlMode) { applyColor(c); return; }
    if (c === '#111111') applyHighlight('transparent'); // pastille défaut = retirer le surlignage
    else applyHighlight(hexToHl(c));
  };
  // Insère un « tableau » LIBRE de rows×cols cases (demande Thomas). Chaque case peut recevoir
  // une image collée OU du texte. Grille CSS (éditeur + aperçu rapport). data-cols = nb de
  // colonnes ; data-w = largeur % (redimensionnable ensuite).
  // (tablePicker est déclaré plus haut, avant le return conditionnel — cf. crash React #300.)
  const insertGrid = (rows, cols) => {
    const cell = '<div data-cell="1" style="min-width:0;min-height:64px;border:1px dashed #cbd5e1;border-radius:6px;padding:6px 8px;box-sizing:border-box;"></div>';
    const html = `<div data-grid="1" data-cols="${cols}" data-w="100" style="display:grid;grid-template-columns:repeat(${cols},1fr);gap:8px;margin:8px 0;width:100%;box-sizing:border-box;">${cell.repeat(rows * cols)}</div><div><br></div>`;
    textareaRef.current?.insertHtml?.(html);
    setTablePicker(false);
  };

  // Inputs fichiers (hidden)
  const fileInputs = (
    <>
      <input ref={gallRef} type="file" accept="image/*" multiple style={{ display:'none' }} onChange={e => readFiles(e.target.files)}/>
      <input ref={camRef} type="file" accept="image/*" capture="environment" style={{ display:'none' }}
        onChange={e => { if (e.target.files?.length) readFiles(e.target.files, true); setTimeout(() => { if(camRef.current) camRef.current.value=''; }, 200); }}/>
    </>
  );

  return (
    <div className="modal-overlay" style={{ zIndex:40 }}>
      {confirmClose && (
        <div onClick={() => setConfirmClose(false)} style={{ position:'fixed', inset:0, zIndex:60, background:'rgba(0,0,0,0.45)', display:'flex', alignItems:'center', justifyContent:'center', padding:20 }}>
          <div onClick={e => e.stopPropagation()} role="alertdialog" aria-label="Enregistrer les modifications ?"
            style={{ width:360, maxWidth:'100%', background:'white', borderRadius:14, padding:'18px 18px 14px', boxShadow:'0 12px 40px rgba(0,0,0,0.3)' }}>
            <p style={{ margin:0, fontSize:16, fontWeight:800, color:DA.black }}>Enregistrer les modifications ?</p>
            <p style={{ margin:'6px 0 14px', fontSize:13, color:DA.gray, lineHeight:1.45 }}>
              Cette observation a été modifiée. Sans enregistrer, ces modifications seront perdues.
            </p>
            <div style={{ display:'flex', flexDirection:'column', gap:8 }}>
              <button onClick={() => { setConfirmClose(false); handleSave(); }}
                style={{ padding:'12px', borderRadius:10, border:'none', background:DA.black, color:'white', fontSize:14, fontWeight:800, cursor:'pointer' }}>
                Enregistrer
              </button>
              <div style={{ display:'flex', gap:8 }}>
                <button onClick={() => setConfirmClose(false)}
                  style={{ flex:1, padding:'10px', borderRadius:10, border:`1.5px solid ${DA.border}`, background:'white', color:DA.black, fontSize:13, fontWeight:700, cursor:'pointer' }}>
                  Continuer à modifier
                </button>
                <button onClick={() => { setConfirmClose(false); handleClose(); }}
                  style={{ flex:1, padding:'10px', borderRadius:10, border:'none', background:'none', color:DA.red, fontSize:13, fontWeight:700, cursor:'pointer' }}>
                  Ne pas enregistrer
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      <div className="modal-sheet-flex">
        {/* Sticky header */}
        <div style={{ padding: isDesktop ? '16px 24px 12px' : '14px 16px 12px', borderBottom:`1px solid ${DA.border}`, flexShrink:0 }}>
          <div style={{ display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:draftRestored ? 8 : 0 }}>
            <p style={{ fontWeight:700,fontSize:15,color:DA.black }}>
              {item ? "Modifier l'observation" : 'Nouvelle observation'}
            </p>
            <button onClick={requestClose} aria-label="Fermer" style={{ background:'none',border:'none',cursor:'pointer',color:DA.grayL,display:'flex',alignItems:'center',justifyContent:'center',padding:4 }}><Ic n="x" s={20}/></button>
          </div>
          {draftRestored && (
            <div style={{ display:'flex',alignItems:'center',gap:6,padding:'6px 10px',background:'#FFF7ED',border:'1px solid #FCD34D',borderRadius:8,marginTop:8 }}>
              <span style={{ fontSize:11,color:'#92400E',fontWeight:600 }}>📝 Brouillon restauré</span>
              <button onClick={() => { setDraftRestored(false); try { localStorage.removeItem(DRAFT_KEY(item?.id)); } catch {} setForm(item ? { ...item, photos:(item.photos||[]).filter(ph=>ph.data), suivi:item.suivi||'rien', commentaireAlign: item.commentaireAlign||'left' } : { titre:'',commentaire:'',urgence:'rien',photos:[],suivi:'rien',commentaireAlign:'left' }); }}
                style={{ marginLeft:'auto',fontSize:10,color:'#92400E',background:'none',border:'1px solid #FCD34D',borderRadius:5,padding:'2px 7px',cursor:'pointer',fontWeight:600 }}>
                Ignorer
              </button>
            </div>
          )}
          {fileInputs}
          {cameraOpen && <CameraCapture onShot={onCameraShot} onNative={openNativeCamera} onClose={onCameraClose}
            onPlace={((form.plans || []).length > 0 || onPlaceOnZonePlan) ? onCameraPlace : null}/>}
        </div>
        {/* Scrollable content */}
        <div style={{ flex:1, overflowY:'auto', padding: isDesktop ? '16px 24px' : '14px 16px' }}>

          {/* Titre */}
          <div style={{ marginBottom:14 }}>
            <label style={{ display:'block',fontSize:12,fontWeight:600,color:DA.gray,marginBottom:6,textTransform:'uppercase',letterSpacing:0.5 }}>Intitulé{liveTag('titre')}</label>
            <div style={{ position:'relative' }}>
            <input ref={titleInputRef} value={form.titre} onChange={e => { setForm(f => ({ ...f, titre: e.target.value })); sendTitleCursor(e); }}
              onSelect={sendTitleCursor} onKeyUp={sendTitleCursor}
              placeholder="Ex: Fissures, Humidité…"
              style={{ width:'100%',border:`1px solid ${liveDraft?.field === 'titre' ? liveColor : DA.border}`,boxShadow: liveDraft?.field === 'titre' ? `0 0 0 2px ${liveColor}33` : 'none',borderRadius:8,padding:'12px 14px',fontSize:16,outline:'none',boxSizing:'border-box' }}
              onFocus={e => { titleFocusRef.current = true; e.target.style.borderColor=DA.red; }} onBlur={e => { titleFocusRef.current = false; e.target.style.borderColor=DA.border; liveRef.current?.refresh(); liveRef.current?.cursor(null, null); }}/>
              <TitleCursors inputRef={titleInputRef} marks={liveMarks.titre} value={form.titre}/>
            </div>
            {/* Menu « Zone » retiré (demande Thomas 16/11) : on déplace l'observation par
                glisser-déposer dans la page Visite (PC : souris ; téléphone : poignée ⠿ →
                zones repliées, cf. ObsTouchMover). */}
          </div>

          {/* Niveau + Suivi — une seule ligne */}
          <div style={{ display:'flex',gap:8,marginBottom:14,overflowX:'auto' }}>
            {/* Groupe Niveau */}
            <div style={{ display:'inline-flex',alignItems:'center',gap:2,background:'#F8F8F8',border:`1px solid ${DA.border}`,borderRadius:10,padding:'5px 7px',flexShrink:0 }}>
              <span style={{ fontSize:10,fontWeight:800,color:DA.gray,textTransform:'uppercase',letterSpacing:0.8,paddingRight:6,paddingLeft:2,whiteSpace:'nowrap',borderRight:`1px solid ${DA.border}`,marginRight:4 }}>Niveau</span>
              {Object.entries(URGENCE).map(([k, u]) => {
                const on = form.urgence === k;
                return (
                  <button key={k} onClick={() => setForm(f => ({ ...f, urgence: k }))}
                    style={{ padding:'4px 9px',borderRadius:6,fontSize:12,fontWeight:on?700:500,border:'none',background:on?u.dot:'transparent',color:on?'white':'#777',cursor:'pointer',whiteSpace:'nowrap',flexShrink:0,display:'flex',alignItems:'center',gap:3 }}>
                    {!on && <span style={{ width:5,height:5,borderRadius:'50%',background:u.dot,flexShrink:0 }}/>}
                    {u.label}
                  </button>
                );
              })}
            </div>
            {/* Groupe Suivi */}
            <div style={{ display:'inline-flex',alignItems:'center',gap:2,background:'#F8F8F8',border:`1px solid ${DA.border}`,borderRadius:10,padding:'5px 7px',flexShrink:0 }}>
              <span style={{ fontSize:10,fontWeight:800,color:DA.gray,textTransform:'uppercase',letterSpacing:0.8,paddingRight:6,paddingLeft:2,whiteSpace:'nowrap',borderRight:`1px solid ${DA.border}`,marginRight:4 }}>Suivi</span>
              {Object.entries(SUIVI).map(([k, s]) => {
                const on = form.suivi === k;
                return (
                  <button key={k} onClick={() => setForm(f => ({ ...f, suivi: k }))}
                    style={{ padding:'4px 9px',borderRadius:6,fontSize:12,fontWeight:on?700:500,border:'none',background:on?s.dot:'transparent',color:on?'white':'#777',cursor:'pointer',whiteSpace:'nowrap',flexShrink:0,display:'flex',alignItems:'center',gap:3 }}>
                    {!on && <span style={{ width:5,height:5,borderRadius:'50%',background:s.dot,flexShrink:0 }}/>}
                    {s.label}
                  </button>
                );
              })}
            </div>
          </div>
          {/* Groupe Dates de suivi — seulement pour une observation DATÉE (bouton « Dater » de son
              bandeau, onglet Visite). « Levée le » apparaît quand elle est Fait ; vider « Ouverte
              le » retire les dates. */}
          {!!form.dateOuverture && (() => {
            const ref = visiteDate || todayIso();
            const ouv = form.dateOuverture;
            const done = form.suivi === 'fait';
            const clo = form.dateCloture || (done ? ref : '');
            const run = ouv ? durationFr(ouv, done ? clo : ref) : '';
            const dateInput = { fontSize:12, fontWeight:600, color:DA.black, border:'none', background:'transparent', fontFamily:'inherit', padding:'2px 0', outline:'none', cursor:'pointer', minWidth:0 };
            return (
              <div style={{ display:'flex',alignItems:'center',gap:6,background:'#F8F8F8',border:`1px solid ${DA.border}`,borderRadius:10,padding:'5px 9px',flexWrap:'wrap',width:'fit-content',maxWidth:'100%',marginTop:-6,marginBottom:14 }}>
                <span style={{ fontSize:10,fontWeight:800,color:DA.gray,textTransform:'uppercase',letterSpacing:0.8,paddingRight:6,paddingLeft:2,whiteSpace:'nowrap',borderRight:`1px solid ${DA.border}`,marginRight:2 }}>Dates</span>
                <span style={{ fontSize:11,color:'#777',whiteSpace:'nowrap' }}>Ouverte le</span>
                <input type="date" value={ouv} max={done ? (clo || undefined) : undefined}
                  onChange={e => setForm(f => ({ ...f, dateOuverture: e.target.value || undefined }))} style={dateInput}/>
                {done ? (
                  <>
                    <span style={{ fontSize:11,color:SUIVI.fait.text,fontWeight:700,whiteSpace:'nowrap' }}>→ Levée le</span>
                    <input type="date" value={clo} min={ouv || undefined}
                      onChange={e => setForm(f => ({ ...f, dateCloture: e.target.value || undefined }))} style={{ ...dateInput, color:SUIVI.fait.text }}/>
                  </>
                ) : (run && run !== 'le jour même') ? (
                  <span style={{ fontSize:11,color:'#C2410C',fontWeight:700,whiteSpace:'nowrap' }}>· ouverte depuis {run}</span>
                ) : null}
              </div>
            );
          })()}

          {/* Commentaire — pleine largeur */}
          <div style={{ marginBottom:14 }}>
            <label style={{ display:'block',fontSize:12,fontWeight:600,color:DA.gray,textTransform:'uppercase',letterSpacing:0.5,marginBottom:6 }}>Commentaire{liveTag('commentaire')}</label>

            {/* Toolbar : G/I/S + séparateur + alignements. COLLANTE (retour Thomas 02/11 : « quand le
                texte est super long je ne vois plus les outils ») : reste en haut pendant le défilement. */}
            <div style={{ display:'flex',gap:3,marginBottom:0,alignItems:'center',flexWrap:'wrap',padding:'6px 8px',background:'#F8F8F8',border:`1px solid ${DA.border}`,borderRadius:'8px 8px 0 0',borderBottom:'none',
              position:'sticky',top: isDesktop ? -16 : -14,zIndex:6 }}>{/* = -padding du conteneur qui défile : collée tout en haut */}
              {FMT_BTNS.map((btn) => (
                <button key={btn.cmd} type="button" title={btn.title}
                  onMouseDown={e => { e.preventDefault(); document.execCommand(btn.cmd); textareaRef.current?.getEditor()?.focus(); }}
                  style={{ width:30,height:28,borderRadius:5,border:`1px solid ${DA.border}`,background:'white',color:DA.black,fontSize:btn.fs??13,fontWeight:btn.fw??400,fontStyle:btn.fi??'normal',textDecoration:btn.td??'none',cursor:'pointer',userSelect:'none',display:'flex',alignItems:'center',justifyContent:'center',flexShrink:0 }}>
                  {btn.label}
                </button>
              ))}
              <div style={{ width:1,height:20,background:DA.border,margin:'0 4px',flexShrink:0 }}/>
              {ALIGN_BTNS.map(a => (
                <button key={a.k} type="button" title={a.title}
                  onMouseDown={e => { e.preventDefault(); setForm(f => ({ ...f, commentaireAlign: a.k })); }}
                  style={{ width:30,height:28,borderRadius:5,fontSize:14,cursor:'pointer',flexShrink:0,
                    border:`1.5px solid ${form.commentaireAlign===a.k ? DA.red : DA.border}`,
                    background: form.commentaireAlign===a.k ? DA.redL : 'white',
                    color: form.commentaireAlign===a.k ? DA.red : DA.gray,
                    display:'flex',alignItems:'center',justifyContent:'center' }}>
                  {a.sym}
                </button>
              ))}
              <div style={{ width:1,height:20,background:DA.border,margin:'0 4px',flexShrink:0 }}/>
              {/* Bouton SURLIGNEUR : bascule les pastilles entre couleur du TEXTE et SURLIGNAGE
                  (fond translucide, mêmes couleurs) — demande Thibaud. */}
              <button type="button" title={hlMode ? 'Surligneur actif — cliquez une couleur pour surligner (pastille noire = retirer)' : 'Surligner le texte (fond de couleur)'}
                onMouseDown={e => { e.preventDefault(); setHlMode(v => !v); }}
                style={{ width:30,height:28,borderRadius:5,cursor:'pointer',flexShrink:0,fontSize:14,display:'flex',alignItems:'center',justifyContent:'center',
                  border:`1.5px solid ${hlMode ? DA.red : DA.border}`, background: hlMode ? DA.redL : 'white', color: hlMode ? DA.red : DA.gray }}>
                🖍
              </button>
              {/* Pastilles : couleur du texte, OU surlignage si le mode surligneur est actif. */}
              {COLOR_SWATCHES.map(s => (
                <button key={s.c} type="button" title={hlMode ? `Surligner : ${s.t}` : `Couleur : ${s.t}`}
                  onMouseDown={e => { e.preventDefault(); onSwatch(s.c); }}
                  style={{ width:22,height:22,borderRadius:'50%',flexShrink:0,padding:0,cursor:'pointer',
                    border: hlMode ? `2px solid ${DA.red}` : '1.5px solid rgba(0,0,0,0.15)',
                    background:s.c, boxShadow:'0 1px 2px rgba(0,0,0,0.12)' }}/>
              ))}
              <div style={{ width:1,height:20,background:DA.border,margin:'0 4px',flexShrink:0 }}/>
              {/* Insérer un tableau LIBRE : sélecteur de taille (lignes × colonnes). Chaque case = image ou texte. */}
              <div style={{ position:'relative', flexShrink:0 }}>
                <button type="button" title="Insérer un tableau (choisir lignes × colonnes)"
                  onMouseDown={e => { e.preventDefault(); setTablePicker(v => !v); }}
                  style={{ height:24,padding:'0 8px',borderRadius:6,border:`1px solid ${tablePicker ? DA.red : DA.border}`,
                    background: tablePicker ? DA.redL : 'white', color: tablePicker ? DA.red : DA.gray,
                    cursor:'pointer',fontSize:11,fontWeight:700,display:'flex',alignItems:'center',gap:4 }}>
                  <span style={{ fontSize:13,lineHeight:1 }}>▦</span> Tableau
                </button>
                {tablePicker && <TableSizePicker onPick={insertGrid} onClose={() => setTablePicker(false)}/>}
              </div>
            </div>

            {/* Éditeur + bouton dictaphone flottant (cercle, push-to-talk) — posé en bas à droite
                de la zone de texte pour rester accessible sans gêner la lecture du commentaire. */}
            <div style={{ position:'relative' }}>
              <RichTextArea
                ref={textareaRef}
                value={form.commentaire || ''}
                syncKey={editorSyncKey}
                remoteMarks={liveMarks.commentaire.length ? liveMarks.commentaire : null}
                onChange={val => setForm(f => ({ ...f, commentaire: val }))}
                onPasteImage={handlePasteCommentImage}
                onAnnotateImage={handleAnnotateCommentImage}
                placeholder="Description détaillée — fissures, localisation précise, préconisations, réserves… (Ctrl+V pour coller une capture)"
                textAlign={form.commentaireAlign || 'left'}
                style={{ width:'100%', border:`1px solid ${recording ? DA.red : liveDraft?.field === 'commentaire' ? liveColor : DA.border}`, boxShadow: !recording && liveDraft?.field === 'commentaire' ? `0 0 0 2px ${liveColor}33` : 'none', borderRadius:'0 0 8px 8px', padding:'12px 14px', paddingBottom:24, fontSize:16, lineHeight:1.7, minHeight: isDesktop ? 110 : 84, boxSizing:'border-box', fontFamily:'inherit' }}
                onFocus={() => { if (textareaRef.current?.getEditor()) textareaRef.current.getEditor().style.borderColor = DA.red; }}
                onBlur={() => { if (!recording && textareaRef.current?.getEditor()) textareaRef.current.getEditor().style.borderColor = DA.border; liveRef.current?.cursor(null, null); }}
              />

              {/* Gros bouton rond push-to-talk — COLLANT en bas : sur un long texte, il reste visible
                  (en bas de l'écran) au lieu de partir tout en bas du champ. Texte court : même place
                  qu'avant (bas-droite du champ). Masqué sur PC sans écran tactile (hideMic). */}
              {!hideMic && <div style={{ position:'sticky', bottom:12, height:0, display:'flex', justifyContent:'flex-end', pointerEvents:'none', zIndex:6 }}>
              <button
                title={recording ? 'Relâcher pour terminer' : 'Maintenir pour dicter'}
                onPointerDown={e => { e.preventDefault(); try { e.currentTarget.setPointerCapture(e.pointerId); } catch {} if (!recordingRef.current) startDictaphone(); }}
                onPointerUp={() => { if (recordingRef.current) stopDictaphone(); }}
                onPointerCancel={() => { if (recordingRef.current) stopDictaphone(); }}
                style={{ pointerEvents:'auto', marginTop:-68, marginRight:12, flexShrink:0, width:56, height:56, borderRadius:'50%', border:'none', background:recording ? '#991b1b' : DA.red, color:'white', display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer', userSelect:'none', WebkitUserSelect:'none', touchAction:'none', transition:'background 0.15s, transform 0.1s', transform:recording?'scale(1.08)':'scale(1)', boxShadow:recording?'0 0 0 6px rgba(185,28,28,0.25), inset 0 2px 6px rgba(0,0,0,0.25)':'0 3px 10px rgba(185,28,28,0.4)' }}>
                <Ic n={recording ? 'spn' : 'mic'} s={24}/>
              </button>
              </div>}
            </div>

            {/* Retour en direct de la dictée : on voit quand parler, puis les mots qui arrivent. */}
            {(recording || interimText || aiPhase === 'transcribing') && (
              <div style={{ display:'flex', alignItems:'flex-start', gap:8, margin:'6px 0 0', padding:'8px 12px', borderRadius:10,
                background: DA.redL, border:`1px solid ${micReady || interimText ? DA.red : '#FCA5A5'}` }}>
                <span style={{ width:9, height:9, borderRadius:'50%', marginTop:5, flexShrink:0, background: micReady ? DA.red : '#FCA5A5',
                  boxShadow: micReady ? '0 0 0 4px rgba(227,5,19,0.18)' : 'none', transition:'all 0.2s' }}/>
                <span style={{ fontSize:14, lineHeight:1.45, color: interimText ? DA.black : DA.gray, fontStyle: interimText ? 'normal' : 'italic' }}>
                  {interimText ? interimText + '…'
                    : aiPhase === 'transcribing' && !recording ? 'Transcription en cours…'
                    : aiPhase ? (micReady ? 'Parlez… le texte s\'écrit quand vous relâchez' : 'Préparation du micro…')
                    : micReady ? 'Parlez, je vous écoute…' : 'Préparation du micro…'}
                </span>
              </div>
            )}
            {aiNote && (
              <div role="status" style={{ margin:'6px 0 0', padding:'7px 12px', borderRadius:10, background:'#F3F4F6', color:DA.gray, fontSize:12.5, lineHeight:1.4 }}>
                {aiNote}
              </div>
            )}

            {/* IA — 2 boutons : le SUPER « Améliorer » (un seul geste, l'IA décide : champ vide →
                rédige depuis intitulé + photos ; texte présent → corrige + reformule + enrichit
                structure) + « Corriger » (ortho pure, safe). flexWrap : les volets passent dessous. */}
            <div style={{ display:'flex',gap:8,marginTop:8,flexWrap:'wrap' }}>
              <button onClick={ameliorer} disabled={improving}
                style={{ flex:2,minWidth:150,padding:'11px 14px',borderRadius:10,border:'none',background: improving ? '#6B7280' : DA.black,color:'white',display:'flex',alignItems:'center',justifyContent:'center',gap:6,fontSize:13,fontWeight:700,cursor: improving ? 'default':'pointer',whiteSpace:'nowrap' }}>
                <span style={{ color:'#FCA5A5',lineHeight:0,display:'inline-flex' }}><Ic n={improving ? 'spn' : 'spk'} s={14}/></span>
                {improving ? 'Analyse…' : (form.commentaire?.trim() ? 'Améliorer avec l\'IA' : 'Rédiger avec l\'IA')}
              </button>
              {form.commentaire?.trim() && (
                <button onClick={fixSpelling} disabled={correcting}
                  style={{ flex:1,minWidth:110,padding:'11px 14px',borderRadius:10,border:`1.5px solid ${DA.border}`,background:'white',color:DA.gray,display:'flex',alignItems:'center',justifyContent:'center',gap:6,fontSize:13,fontWeight:600,cursor:'pointer',opacity:correcting?0.6:1,whiteSpace:'nowrap' }}>
                  {correcting ? <Ic n="spn" s={13}/> : <Ic n="chk" s={13}/>}
                  Corriger
                </button>
              )}
            </div>

            {/* Volet « Améliorer » — proposition de rédaction (champ vide) OU suggestions à valider */}
            {improveErr && (
              <div style={{ marginTop:6,padding:'7px 10px',background: improveErr.includes('✓') ? '#F0FDF4' : '#FEF2F2',border:`1px solid ${improveErr.includes('✓') ? '#BBF7D0' : '#FECACA'}`,borderRadius:8,fontSize:12,color: improveErr.includes('✓') ? '#15803D' : '#B91C1C' }}>
                {improveErr}
              </div>
            )}
            {genProposal && (
              <div style={{ marginTop:8,border:'1px solid #E5E7EB',borderRadius:10,overflow:'hidden' }}>
                <div style={{ background:'#F9FAFB',padding:'8px 12px',display:'flex',alignItems:'center',justifyContent:'space-between',borderBottom:'1px solid #E5E7EB',gap:8 }}>
                  <span style={{ fontWeight:700,color:'#374151',fontSize:11,textTransform:'uppercase',letterSpacing:0.5 }}>Proposition de rédaction</span>
                  <button onClick={() => setGenProposal(null)} style={{ background:'white',color:'#6B7280',border:'1px solid #D1D5DB',borderRadius:6,padding:'4px 10px',fontSize:11,fontWeight:600,cursor:'pointer' }}>✕</button>
                </div>
                <div style={{ padding:'10px 12px',background:'white',fontSize:13,color:'#1e1e2e',lineHeight:1.6,whiteSpace:'pre-wrap' }}>{genProposal}</div>
                <div style={{ padding:'8px 12px',background:'#F9FAFB',borderTop:'1px solid #E5E7EB' }}>
                  <button onClick={useGenProposal} style={{ width:'100%',background:DA.black,color:'white',border:'none',borderRadius:8,padding:'9px 0',fontSize:12.5,fontWeight:700,cursor:'pointer' }}>Utiliser ce texte</button>
                </div>
              </div>
            )}
            {vigilanceLoading && (
              <div style={{ marginTop:8,padding:'8px 12px',display:'flex',alignItems:'center',gap:8,fontSize:12,color:'#6B7280',border:'1px solid #E5E7EB',borderRadius:10,background:'#F9FAFB' }}>
                <Ic n="spn" s={13}/> Analyse des photos pour les points à vérifier…
              </div>
            )}
            {rewrite && (
              <RewritePanel segments={rewrite.segments} onToggle={toggleRewrite} onAll={setAllRewrite}
                onApply={applyRewrite} onClose={() => setRewrite(null)}/>
            )}
            {!rewrite && improveList && improveList.length > 0 && (
              <div style={{ marginTop:8,border:'1px solid #E5E7EB',borderRadius:10,overflow:'hidden',fontSize:12 }}>
                <div style={{ background:'#F9FAFB',padding:'8px 12px',display:'flex',alignItems:'center',justifyContent:'space-between',borderBottom:'1px solid #E5E7EB',gap:8 }}>
                  <span style={{ fontWeight:700,color:'#374151',fontSize:11,textTransform:'uppercase',letterSpacing:0.5 }}>Suggestions de l'IA</span>
                  <button onClick={() => { setImproveList(null); setImproveApplied(new Set()); }} style={{ background:'white',color:'#6B7280',border:'1px solid #D1D5DB',borderRadius:6,padding:'4px 10px',fontSize:11,fontWeight:600,cursor:'pointer' }}>✕</button>
                </div>
                <div style={{ padding:'4px 0',background:'white' }}>
                  {improveList.map((seg, idx) => {
                    const done = improveApplied.has(idx);
                    const tag = seg.kind === 'correction' ? { t:'Faute', c:'#B45309', bg:'#FEF3C7' }
                      : seg.kind === 'reformulation' ? { t:'Reformulation', c:'#1D4ED8', bg:'#DBEAFE' }
                      : { t: seg.certitude === 'à vérifier' ? 'À vérifier' : 'Point de vigilance', c:'#059669', bg:'#D1FAE5' };
                    return (
                      <div key={idx} style={{ padding:'10px 12px',borderTop: idx>0 ? '1px solid #F3F4F6':'none',opacity: done?0.55:1 }}>
                        <div style={{ display:'flex',alignItems:'center',gap:6,marginBottom:5 }}>
                          <span style={{ fontSize:9.5,fontWeight:700,color:tag.c,background:tag.bg,borderRadius:5,padding:'2px 6px',textTransform:'uppercase',letterSpacing:0.3 }}>{tag.t}</span>
                        </div>
                        {seg.kind !== 'ajout' && (
                          <div style={{ fontSize:11,color:'#9CA3AF',textDecoration: done?'none':'line-through',marginBottom:6,lineHeight:1.5 }}>{seg.extrait}</div>
                        )}
                        <div style={{ display:'flex',flexDirection:'column',gap:6 }}>
                          {(seg.kind === 'ajout' ? [seg.texte] : seg.propositions).map((prop, pi) => (
                            <div key={pi} style={{ display:'flex',alignItems:'flex-start',gap:8 }}>
                              <span style={{ flex:1,fontSize:12.5,color:'#1e1e2e',lineHeight:1.5 }}>{prop}</span>
                              <button onClick={() => applyImprove(idx, prop)} disabled={done}
                                style={{ flexShrink:0,background: done ? '#9CA3AF' : '#059669',color:'white',border:'none',borderRadius:6,padding:'5px 11px',fontSize:11,fontWeight:600,cursor: done?'default':'pointer',minWidth:64 }}>
                                {done ? '✓' : (seg.kind === 'ajout' ? 'Ajouter' : 'Choisir')}
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {spellError && (
              <div style={{ marginTop:6,padding:'7px 10px',background: spellError.includes('✓') ? '#F0FDF4' : '#FEF2F2',border:`1px solid ${spellError.includes('✓') ? '#BBF7D0' : '#FECACA'}`,borderRadius:8,fontSize:12,color:spellError.includes('✓') ? '#15803D' : '#B91C1C' }}>
                {spellError}
              </div>
            )}

            {spellDiff && (() => {
              const fixes = spellDiff.segments.filter(s => s.type === 'fix');
              const activeCount = fixes.filter(s => s.active).length;
              return (
                <div style={{ marginTop:8, border:'1px solid #E5E7EB', borderRadius:10, overflow:'hidden', fontSize:12 }}>
                  {/* Barre d'en-tête */}
                  <div style={{ background:'#F9FAFB', padding:'8px 12px', display:'flex', alignItems:'center', justifyContent:'space-between', borderBottom:'1px solid #E5E7EB', gap:8, flexWrap:'wrap' }}>
                    <div style={{ display:'flex', alignItems:'center', gap:8 }}>
                      <span style={{ fontWeight:700, color:'#374151', fontSize:11, textTransform:'uppercase', letterSpacing:0.5 }}>Corrections proposées</span>
                      <span style={{ fontSize:11, color:'#6B7280' }}>{activeCount}/{fixes.length} sélectionnée{activeCount !== 1 ? 's' : ''}</span>
                    </div>
                    <div style={{ display:'flex', gap:6 }}>
                      <button onClick={() => setSpellDiff(d => ({ ...d, segments: d.segments.map(s => s.type === 'fix' ? { ...s, active: true } : s) }))}
                        style={{ background:'white', color:'#374151', border:'1px solid #D1D5DB', borderRadius:6, padding:'4px 10px', fontSize:11, fontWeight:600, cursor:'pointer' }}>
                        Tout
                      </button>
                      <button onClick={() => setSpellDiff(d => ({ ...d, segments: d.segments.map(s => s.type === 'fix' ? { ...s, active: false } : s) }))}
                        style={{ background:'white', color:'#6B7280', border:'1px solid #D1D5DB', borderRadius:6, padding:'4px 10px', fontSize:11, fontWeight:600, cursor:'pointer' }}>
                        Aucune
                      </button>
                      <button onClick={() => applyDiff()}
                        disabled={activeCount === 0}
                        style={{ background: activeCount > 0 ? '#059669' : '#9CA3AF', color:'white', border:'none', borderRadius:6, padding:'4px 12px', fontSize:11, fontWeight:700, cursor: activeCount > 0 ? 'pointer' : 'default' }}>
                        ✓ Appliquer ({activeCount})
                      </button>
                      <button onClick={() => setSpellDiff(null)}
                        style={{ background:'white', color:'#6B7280', border:'1px solid #D1D5DB', borderRadius:6, padding:'4px 10px', fontSize:11, fontWeight:600, cursor:'pointer' }}>
                        ✕
                      </button>
                    </div>
                  </div>
                  {/* Légende */}
                  <div style={{ background:'#FFFBEB', padding:'5px 12px', borderBottom:'1px solid #FDE68A', fontSize:10, color:'#92400E' }}>
                    Clique sur une correction pour la sélectionner / désélectionner
                  </div>
                  {/* Texte avec corrections */}
                  <div style={{ padding:'10px 12px', lineHeight:1.9, color:'#1F2937', background:'white' }}>
                    {spellDiff.segments.map((seg, i) => {
                      if (seg.type === 'eq') return <span key={i}>{seg.text}</span>;
                      const on = seg.active;
                      return (
                        <span key={i}
                          onClick={() => toggleFix(seg.id)}
                          title={on ? 'Cliquer pour ignorer cette correction' : 'Cliquer pour accepter cette correction'}
                          style={{ cursor:'pointer', borderRadius:3, padding:'1px 2px', border: on ? '1px solid transparent' : '1px dashed #D1D5DB', background: on ? 'transparent' : '#F9FAFB', display:'inline' }}>
                          {on ? (
                            <>
                              {seg.del && <span style={{ background:'#FEE2E2', color:'#991B1B', textDecoration:'line-through', borderRadius:2, padding:'0 2px', marginRight:1 }}>{seg.del}</span>}
                              {seg.add && <span style={{ background:'#DCFCE7', color:'#166534', fontWeight:700, borderRadius:2, padding:'0 2px' }}>{seg.add}</span>}
                            </>
                          ) : (
                            <span style={{ color:'#9CA3AF', textDecoration:'line-through' }}>{seg.del || seg.add}</span>
                          )}
                        </span>
                      );
                    })}
                  </div>
                </div>
              );
            })()}

          </div>

          {/* Photos — pleine largeur */}
          <div style={{ marginBottom:14 }}>
            <div style={{ display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:8,gap:6,flexWrap:'wrap' }}>
              <label style={{ fontSize:12,fontWeight:600,color:DA.gray,textTransform:'uppercase',letterSpacing:0.5 }}>Photos ({form.photos.length})
                {livePhotoPending.length > 0 && (
                  <span style={{ marginLeft:8, display:'inline-flex', alignItems:'center', gap:4, padding:'1px 8px', borderRadius:20, background:DA.grayXL, color:DA.gray, fontSize:11, fontWeight:700, textTransform:'none', letterSpacing:0 }}>
                    <Ic n="spn" s={11}/> {[...new Set(livePhotoPending)].join(', ')} ajoute{livePhotoPending.length > 1 ? 'nt' : ''} une photo…
                  </span>
                )}
              </label>
              {/* Retour Thomas 16/11 : les petits boutons Enreg. / Galerie / Photo (doublons des grandes
                  tuiles juste en dessous) sont retirés. Téléphone : interrupteur « Rafale » = viseur de
                  l'app (rafale sans validation, zoom, « Placer ») ou appareil photo du téléphone. */}
              {!isDesktop && (
                <button role="switch" aria-checked={appCam} onClick={() => { const v = !appCam; setAppCam(v); setUseAppCamera(v); }}
                  title={appCam ? 'Viseur de l\'app : rafale sans validation' : 'Appareil photo du téléphone'}
                  style={{ display:'flex', alignItems:'center', gap:7, background:'none', border:'none', cursor:'pointer', padding:'4px 0', color: appCam ? DA.black : DA.grayL, fontSize:12.5, fontWeight:700 }}>
                  Rafale
                  <span aria-hidden="true" style={{ width:34, height:20, borderRadius:10, background: appCam ? DA.red : '#D1D5DB', position:'relative', flexShrink:0, transition:'background 0.15s' }}>
                    <span style={{ position:'absolute', top:2, left: appCam ? 16 : 2, width:16, height:16, borderRadius:'50%', background:'white', boxShadow:'0 1px 2px rgba(0,0,0,0.25)', transition:'left 0.15s' }}/>
                  </span>
                </button>
              )}
            </div>
            {form.photos.length > 0 ? (
              <div style={{ display:'grid',gridTemplateColumns: isDesktop ? 'repeat(5,1fr)' : 'repeat(3,1fr)',gap:8 }}>
                {form.photos.map((ph, i) => (
                  <div key={i} style={{ position:'relative',aspectRatio:'1',borderRadius:8,overflow:'hidden' }}>
                    <ThumbImg
                      src={photoShownSrc(ph)} width={640} alt="" loading="lazy" decoding="async"
                      title="Cliquer pour annoter — appui long pour agrandir"
                      style={{ width:'100%',height:'100%',objectFit:'cover',WebkitTouchCallout:'none',userSelect:'none',cursor:'pointer' }}
                      onContextMenu={e => e.preventDefault()}
                      onPointerDown={() => { lpFiredRef.current = false; longPressTimer.current = setTimeout(() => { lpFiredRef.current = true; setZoomPhotoIdx(i); }, 500); }}
                      onPointerUp={() => { clearTimeout(longPressTimer.current); if (!lpFiredRef.current) setAnnotatingPhotoIdx(i); }}
                      onPointerLeave={() => clearTimeout(longPressTimer.current)}
                      draggable={false}
                    />
                    {(
                      <button onClick={() => setConfirmDelPhotoIdx(i)} aria-label="Supprimer la photo"
                        style={{ position:'absolute',top:4,right:4,background:'#E30513',color:'white',border:'none',borderRadius:'50%',width:28,height:28,display:'flex',alignItems:'center',justifyContent:'center',cursor:'pointer' }}>
                        <Ic n="x" s={13}/>
                      </button>
                    )}
                    {ph.annotations?.length > 0 && (
                      <div title="Annotée"
                        style={{ position:'absolute',bottom:4,right:4,background:DA.red,color:'white',borderRadius:'50%',width:18,height:18,display:'flex',alignItems:'center',justifyContent:'center',pointerEvents:'none' }}>
                        <Ic n="pen" s={9}/>
                      </div>
                    )}
                  </div>
                ))}
                <button onClick={() => gallRef.current.click()} style={{ aspectRatio:'1',borderRadius:8,border:`2px dashed ${DA.border}`,background:'white',display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',gap:3,cursor:'pointer' }}>
                  <Ic n="img" s={15}/><span style={{ fontSize:9,color:DA.grayL }}>Galerie</span>
                </button>
                <button onClick={openCamera} aria-label="Prendre des photos" style={{ aspectRatio:'1',borderRadius:8,border:`2px dashed ${DA.red}`,background:DA.redL,display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',gap:3,cursor:'pointer' }}>
                  <Ic n="cam" s={15}/><span style={{ fontSize:9,color:DA.red,fontWeight:700 }}>Photo</span>
                </button>
              </div>
            ) : (
              <div style={{ display:'grid',gridTemplateColumns:'1fr 1fr',gap:8 }}>
                <div onClick={() => gallRef.current.click()} style={{ height:80,borderRadius:10,border:`2px dashed ${DA.border}`,display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',gap:4,cursor:'pointer',background:DA.grayXL }}>
                  <Ic n="img" s={20}/><span style={{ fontSize:11,color:DA.grayL }}>Galerie</span>
                </div>
                <div onClick={openCamera} role="button" aria-label="Prendre des photos" style={{ height:80,borderRadius:10,border:`2px dashed ${DA.red}`,display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',gap:4,cursor:'pointer',background:DA.redL }}>
                  <Ic n="cam" s={20}/><span style={{ fontSize:11,color:DA.red }}>Prendre photo</span>
                </div>
              </div>
            )}
          </div>

          {compressing && (
            <div style={{ display:'flex',alignItems:'center',gap:8,padding:'8px 12px',background:'#F0FDF4',border:'1px solid #86EFAC',borderRadius:8,marginBottom:12 }}>
              <Ic n="spn" s={13}/>
              <span style={{ fontSize:12,color:'#15803D',fontWeight:600 }}>Traitement des photos…</span>
            </div>
          )}

          {/* Plan(s) PROPRES à l'observation. On n'affiche PAS le plan de la zone ici (demande
              Thomas : « sur une observation je vois le plan général, je veux juste le plan
              correspondant »). La gestion du plan de zone se fait depuis la vue de zone. */}
          {(() => {
            const primaryBg = null;      // pas de plan de zone dans l'éditeur d'observation
            const allZonePlans = [];     // idem : on ne montre que form.plans (plans de l'observation)
            const totalAnnot = 0;
            // Aucun plan (ni zone ni observation) → bouton d'ajout CLAIR pleine largeur : on peut
            // TOUJOURS ajouter un plan propre à l'observation. Avant, toute la section était masquée
            // dans ce cas → aucun moyen d'ajouter, on ne voyait que « Plan (vide) » (retour Thomas).
            if (!allZonePlans.length && !form.plans.length) return (
              <div style={{ marginBottom:14 }}>
                <button onClick={() => setShowPlanPicker(true)}
                  style={{ width:'100%', display:'flex', alignItems:'center', justifyContent:'center', gap:8, padding:'12px', border:`1.5px dashed ${DA.red}`, borderRadius:10, background:DA.redL, color:DA.red, fontSize:13, fontWeight:700, cursor:'pointer' }}>
                  <Ic n="map" s={15}/> Ajouter un plan à cette observation
                </button>
              </div>
            );
            return (
              <div style={{ marginBottom:14 }}>
                <div style={{ display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:8 }}>
                  <label style={{ fontSize:12,fontWeight:600,color:DA.gray,textTransform:'uppercase',letterSpacing:0.5 }}>
                    Plan{allZonePlans.length > 1 ? `s (${allZonePlans.length})` : ''}
                    {totalAnnot > 0 && (
                      <span style={{ marginLeft:6,fontSize:10,background:DA.redL,color:DA.red,borderRadius:10,padding:'2px 7px',border:`1px solid #FECACA` }}>
                        {totalAnnot} annotation{totalAnnot > 1 ? 's' : ''}
                      </span>
                    )}
                  </label>
                  <div style={{ display:'flex', gap:6 }}>
                    {primaryBg && (
                      <button onClick={() => onOpenAnnot(form)}
                        style={{ fontSize:12,fontWeight:600,color:DA.red,background:DA.redL,border:`1px solid #FECACA`,borderRadius:8,padding:'5px 12px',cursor:'pointer',display:'flex',alignItems:'center',gap:5 }}>
                        <Ic n="pen" s={12}/> Annoter
                      </button>
                    )}
                    <button onClick={() => setShowPlanPicker(true)}
                      style={{ fontSize:11,fontWeight:600,color:DA.red,background:DA.redL,border:`1px solid #FECACA`,borderRadius:8,padding:'4px 10px',cursor:'pointer',display:'flex',alignItems:'center',gap:4 }}>
                      <Ic n="plus" s={11}/> Ajouter
                    </button>
                  </div>
                </div>
                <div style={{ display:'flex',flexDirection:'column',gap:8 }}>
                  {allZonePlans.map((zp, zi) => (
                    <div key={zi} onClick={zp.isPrimary ? () => onOpenAnnot(form) : undefined}
                      style={{ position:'relative',borderRadius:10,overflow:'hidden',border:`1px solid ${DA.border}`,cursor:zp.isPrimary?'pointer':'default',background:'#1a1a1a' }}>
                      <img src={zp.annotations?.exported || zp.bg} alt={zp.nom || 'Plan'}
                        style={{ width:'100%',maxHeight:isDesktop?200:140,objectFit:'contain',display:'block' }}/>
                      {zp.nom && (
                        <div style={{ position:'absolute',top:0,left:0,right:0,padding:'4px 8px',background:'rgba(0,0,0,0.55)' }}>
                          <span style={{ fontSize:10,color:'white',fontWeight:600 }}>{zp.nom}</span>
                        </div>
                      )}
                      {zp.isPrimary && (
                        <div style={{ position:'absolute',bottom:0,left:0,right:0,padding:'6px 10px',background:'linear-gradient(transparent,rgba(0,0,0,0.55))',display:'flex',alignItems:'center',gap:5 }}>
                          <Ic n="pen" s={11}/><span style={{ fontSize:11,color:'white',fontWeight:600 }}>Cliquer pour annoter</span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
                {form.plans.map((pl, idx) => {
                  const libPlan = planLibrary.find(p => p.id === pl.planId);
                  const bg = pl.planBg || libPlan?.bg || null;
                  const exported = pl.planAnnotations?.exported || bg;
                  const annotCount = pl.planAnnotations?.paths?.length || 0;
                  return (
                    <div key={pl.id} style={{ display:'flex',alignItems:'stretch',marginTop:8,border:`1px solid ${DA.border}`,borderRadius:10,overflow:'hidden',background:'white' }}>
                      <div onClick={() => setAnnotatingPlanIdx(idx)} style={{ position:'relative',width:72,height:48,background:'#1a1a1a',flexShrink:0,cursor:'pointer' }}>
                        {exported && <img src={exported} alt="" style={{ width:'100%',height:'100%',objectFit:'cover' }}/>}
                        <div style={{ position:'absolute',inset:0,display:'flex',alignItems:'center',justifyContent:'center',background:'rgba(0,0,0,0.35)' }}>
                          <Ic n="pen" s={13}/>
                        </div>
                      </div>
                      <div style={{ flex:1,minWidth:0,padding:'6px 10px',display:'flex',flexDirection:'column',justifyContent:'center' }}>
                        <p style={{ fontSize:12,fontWeight:600,color:DA.black,margin:'0 0 2px',overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap' }}>{libPlan?.nom || 'Plan'}</p>
                        {annotCount > 0
                          ? <span style={{ fontSize:10,color:DA.red,fontWeight:600 }}>{annotCount} annotation{annotCount > 1 ? 's' : ''}</span>
                          : <span style={{ fontSize:10,color:DA.grayL }}>Non annoté · hors rapport</span>
                        }
                      </div>
                      <button onClick={() => setForm(f => ({ ...f, plans: f.plans.filter((_,i) => i !== idx) }))}
                        style={{ padding:'0 12px',border:'none',borderLeft:`1px solid ${DA.border}`,background:'white',cursor:'pointer',color:'#B91C1C',display:'flex',alignItems:'center' }}>
                        <Ic n="del" s={14}/>
                      </button>
                    </div>
                  );
                })}
              </div>
            );
          })()}

        </div>
        {/* Sticky footer */}
        <div style={{ padding: isDesktop ? '12px 24px' : '12px 16px', borderTop:`1px solid ${DA.border}`, background:'white', flexShrink:0 }}>
          <div style={{ display:'flex',gap:8,alignItems:'stretch' }}>
            <button onClick={handleSave} disabled={compressing}
              style={{ flex:1,background:!compressing?DA.black:'#ccc',color:'white',border:'none',borderRadius:10,padding:12,fontSize:15,fontWeight:700,cursor:!compressing?'pointer':'not-allowed' }}>
              Enregistrer l'observation
            </button>
            {/* Mitrailler : après la 1re photo, une nouvelle photo en UN geste (téléphone). */}
            {!isDesktop && shotTaken && (
              <button onClick={openCamera} aria-label="Reprendre une photo" title="Reprendre une photo"
                style={{ flexShrink:0, width:56, background:DA.red, color:'white', border:'none', borderRadius:10, display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer' }}>
                <Ic n="cam" s={22}/>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Action sheet suppression photo — couvre l'écran, boutons larges */}
      {confirmDelPhotoIdx !== null && (
        <div style={{ position:'fixed', inset:0, zIndex:200, display:'flex', flexDirection:'column', justifyContent:'flex-end' }}
          onClick={() => setConfirmDelPhotoIdx(null)}>
          <div style={{ background:'white', borderRadius:'20px 20px 0 0', padding:'20px 16px 36px', boxShadow:'0 -8px 32px rgba(0,0,0,0.18)' }}
            onClick={e => e.stopPropagation()}>
            <div style={{ width:36, height:4, background:'#DDD', borderRadius:2, margin:'0 auto 18px' }}/>
            <p style={{ textAlign:'center', fontSize:13, color:DA.gray, margin:'0 0 16px', fontWeight:600 }}>Supprimer cette photo ?</p>
            <div style={{ display:'flex', flexDirection:'column', gap:10 }}>
              <button onClick={() => { const k = photoKey(form.photos[confirmDelPhotoIdx]); if (k) removedPhotoKeysRef.current.add(k); setForm(f => ({ ...f, photos: f.photos.filter((_,j) => j !== confirmDelPhotoIdx) })); setConfirmDelPhotoIdx(null); }}
                style={{ width:'100%', padding:'15px', background:'#B91C1C', color:'white', border:'none', borderRadius:12, fontSize:16, fontWeight:800, cursor:'pointer' }}>
                Supprimer
              </button>
              <button onClick={() => setConfirmDelPhotoIdx(null)}
                style={{ width:'100%', padding:'15px', background:'#F5F5F5', color:'#333', border:'none', borderRadius:12, fontSize:16, fontWeight:600, cursor:'pointer' }}>
                Annuler
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Zoom photo plein écran — appui long */}
      {zoomPhotoIdx !== null && form.photos[zoomPhotoIdx] && (() => {
        const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
        const canShareFiles = isIOS && typeof navigator.share === 'function' && typeof navigator.canShare === 'function';
        const ph = form.photos[zoomPhotoIdx];
        return (
          <div
            style={{ position:'fixed', inset:0, zIndex:300, background:'rgba(0,0,0,0.92)', display:'flex', alignItems:'center', justifyContent:'center' }}
            onClick={() => setZoomPhotoIdx(null)}
            onContextMenu={e => e.preventDefault()}>
            <img
              src={photoShownSrc(ph)}
              alt=""
              style={{ maxWidth:'100%', maxHeight:'100%', objectFit:'contain', WebkitTouchCallout:'none', userSelect:'none' }}
              draggable={false}
              onContextMenu={e => e.preventDefault()}
            />
            {/* Bouton iOS : enregistrer dans Photos via Web Share API */}
            {canShareFiles && (
              <button
                onClick={async e => {
                  e.stopPropagation();
                  try {
                    const src = photoShownSrc(ph);
                    if (!src) return;
                    const blob = await fetch(src).then(r => r.blob());
                    const file = new File([blob], ph.name || 'photo.jpg', { type: blob.type || 'image/jpeg' });
                    if (navigator.canShare({ files: [file] })) await navigator.share({ files: [file] });
                  } catch { /* annulé ou non supporté */ }
                }}
                style={{ position:'absolute', top:16, right:16, background:'rgba(255,255,255,0.18)', border:'none', borderRadius:10, padding:'10px 14px', color:'white', fontSize:13, fontWeight:600, cursor:'pointer', display:'flex', alignItems:'center', gap:6, backdropFilter:'blur(4px)', WebkitBackdropFilter:'blur(4px)' }}>
                <Ic n="dl" s={15}/> Enregistrer
              </button>
            )}
            {/* Navigation gauche/droite */}
            {form.photos.length > 1 && (
              <>
                <button onClick={e => { e.stopPropagation(); setZoomPhotoIdx(i => (i - 1 + form.photos.length) % form.photos.length); }}
                  style={{ position:'absolute', left:8, top:'50%', transform:'translateY(-50%)', background:'rgba(255,255,255,0.15)', border:'none', borderRadius:'50%', width:44, height:44, color:'white', fontSize:22, cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center' }}>
                  ‹
                </button>
                <button onClick={e => { e.stopPropagation(); setZoomPhotoIdx(i => (i + 1) % form.photos.length); }}
                  style={{ position:'absolute', right:8, top:'50%', transform:'translateY(-50%)', background:'rgba(255,255,255,0.15)', border:'none', borderRadius:'50%', width:44, height:44, color:'white', fontSize:22, cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center' }}>
                  ›
                </button>
                <span style={{ position:'absolute', bottom:16, left:'50%', transform:'translateX(-50%)', color:'rgba(255,255,255,0.6)', fontSize:12 }}>
                  {zoomPhotoIdx + 1} / {form.photos.length}
                </span>
              </>
            )}
          </div>
        );
      })()}
    </div>
  );
}
