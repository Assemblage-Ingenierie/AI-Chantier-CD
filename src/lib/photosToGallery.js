// PHOTOS DE LA VISITE → GALERIE DU TÉLÉPHONE (demande Thomas 03/12 : « au cas où je voudrais les
// avoir sur l'appareil photo »). Geste VOLONTAIRE (bouton « Photos (N) » du Rapport → « Dans la
// galerie ») : une app web ne peut pas écrire en silence dans la galerie (cf. cameraPrefs.js,
// copie automatique coupée le 16/11 à cause du pop-up de téléchargement).
//   • iPhone : feuille de partage native avec TOUTES les photos → « Enregistrer N images » → Photos.
//     La feuille exige un geste FRAIS : on prépare d'abord les fichiers, puis un 2e appui l'ouvre.
//   • Android : une copie par photo (téléchargements → visibles dans la Galerie). Chrome peut
//     demander UNE fois l'autorisation de télécharger plusieurs fichiers.
// Photos converties en JPEG (format accepté partout, y compris l'app Photos de l'iPhone).

const clean = (s, max = 40) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max);

// Noms lisibles et UNIQUES dans la galerie : AIChantier_Projet_Zone_Titre_01.jpg
export function galleryNames(photos, projetNom) {
  const counts = {};
  return photos.map(ph => {
    const base = ['AIChantier', clean(projetNom, 30) || 'chantier', clean(ph.locNom, 20), clean(ph.itemTitre, 30)].filter(Boolean).join('_');
    counts[base] = (counts[base] || 0) + 1;
    return `${base}_${String(counts[base]).padStart(2, '0')}.jpg`;
  });
}

async function toJpeg(blob) {
  if (blob.type === 'image/jpeg') return blob;
  try {
    const bmp = await createImageBitmap(blob);
    const c = document.createElement('canvas');
    c.width = bmp.width; c.height = bmp.height;
    c.getContext('2d').drawImage(bmp, 0, 0);
    bmp.close?.();
    const out = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
    return out || blob;
  } catch { return blob; } // conversion impossible → fichier d'origine
}

// photos : [{ data (dataURL ou URL signée), locNom, itemTitre }] → File[] (les photos illisibles
// sont ignorées). onProgress(n, total).
export async function prepareGalleryFiles(photos, projetNom, onProgress = () => {}) {
  const names = galleryNames(photos, projetNom);
  const files = [];
  for (let i = 0; i < photos.length; i++) {
    try {
      const r = await fetch(photos[i].data);
      if (r.ok) {
        const jpg = await toJpeg(await r.blob());
        files.push(new File([jpg], names[i], { type: 'image/jpeg' }));
      }
    } catch { /* photo suivante */ }
    onProgress(i + 1, photos.length);
  }
  return files;
}

// iPhone : ouvre la feuille de partage (à appeler DIRECTEMENT dans un appui). → 'ok' | 'cancel' | 'unsupported'
export async function shareToGallery(files) {
  if (!files.length || typeof navigator.share !== 'function' || !navigator.canShare?.({ files })) return 'unsupported';
  try { await navigator.share({ files }); return 'ok'; }
  catch (e) { return e?.name === 'AbortError' ? 'cancel' : 'unsupported'; }
}

// Android (et repli) : un téléchargement par photo, espacés pour que Chrome ne les bloque pas.
export async function downloadToGallery(files, gapMs = 350) {
  for (const f of files) {
    try {
      const url = URL.createObjectURL(f);
      const a = document.createElement('a');
      a.href = url; a.download = f.name; a.rel = 'noopener';
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch { /* suivante */ }
    await new Promise(r => setTimeout(r, gapMs));
  }
}
