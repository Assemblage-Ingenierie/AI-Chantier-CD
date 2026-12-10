// IMAGE À AFFICHER POUR UNE PHOTO (incident 10/12, dossier de Thibaud : plusieurs vignettes ET le
// rapport montraient TOUTES la même photo, alors que l'original de chacune était intact).
// Cause : en passant d'une photo à l'autre dans l'éditeur (flèches), une « image annotée » était
// capturée même sans aucun trait, parfois AVANT que la nouvelle photo soit chargée → elle contenait
// la photo précédente. Une image annotée n'a de sens que s'il y a des annotations : sinon on montre
// la photo d'origine. Les photos déjà touchées redeviennent justes sans rien refaire.

// L'image annotée (composite « cuit ») est-elle à utiliser ?
export function hasComposite(ph) {
  return !!(ph?.annotated && Array.isArray(ph.annotations) && ph.annotations.length > 0);
}

// Source à afficher : composite s'il est valable, sinon l'original (composite en tout dernier recours
// si l'original est absent, comme avant).
export function photoShownSrc(ph) {
  if (!ph) return null;
  if (hasComposite(ph)) return ph.annotated;
  return ph.data || ph.annotated || null;
}
