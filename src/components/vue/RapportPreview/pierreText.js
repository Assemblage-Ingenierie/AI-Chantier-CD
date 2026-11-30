// Texte réel (Pierre, 30/11) servant de jeu d'essai au découpage des textes (tests uniquement).
export const PIERRE_SECTIONS = [
  ['Description des bâtiments', [
    "La ferme est composée de trois bâtiments, désignés ci-après maison, étable et grange. La maison n'a pas pu être visitée et une partie des combles de l'étable n'était pas accessible.",
    "Il s'agit de constructions traditionnelles. Les murs extérieurs sont en maçonnerie de moellons, avec des chaînages d'angle souvent en pierre de taille. Le mortier d'origine est en terre ou en chaux selon les zones. De nombreuses zones ont malheureusement été reprises au mortier de ciment. Les charpentes sont en bois et mêlent éléments anciens et récents. Les planchers intermédiaires de l'étable et de la grange sont en bois. D'après l'architecte, la maison comporte également des pans de bois.",
  ]],
  ['Travaux antérieurs', [
    "Une campagne de réhabilitation a été menée sur les trois bâtiments, avec des travaux importants de couverture, de charpente et de maçonnerie. Ces travaux datent probablement de moins de 20 ans. Nous recommandons de rechercher toute information disponible sur leur contenu (devis, factures, plans, DOE, etc.).",
    "Les charpentes ont été reprises, notamment dans l'étable et dans la grange : chevrons entièrement neufs avec pare-pluie, remplacement de certains éléments de fermes et de certaines pannes. Les maçonneries ont également été largement reprises : rehausse en béton armé en tête des murs de l'étable, murs reconstruits, réparations aux enduits ciment, enduits ocre appliqués également sur la maison principale. Ces travaux ont permis de rétablir le clos et couvert des trois bâtiments, certaines zones ayant pu être reconstruites à partir de ruines.",
    "De nombreux tirants ont été ajoutés lors de cette campagne pour limiter les mouvements des murs. Cette disposition contribue au bon chaînage des maçonneries, mais elle ne traite pas les mouvements de sol.",
  ]],
  ['Fissures et sols', [
    "De nombreuses fissures sont apparues depuis ces travaux. Leur nombre laisse penser que les sols d'assise sont sujets à des mouvements. Nous recommandons en conséquence un diagnostic géotechnique G5, afin de s'assurer de la pérennité de la future réhabilitation. Des injections de sol pourraient s'avérer nécessaires, avec un impact financier non négligeable qu'il convient d'anticiper.",
    "Une alternative est envisageable : améliorer la gestion des eaux pluviales (pose de gouttières, stockage ou infiltration des eaux pluviales à distance des fondations) et réaliser une bande stérile en pied de façade. Ces mesures pourraient suffire à stabiliser les mouvements. Une approche progressive pourrait consister à mettre en œuvre ces dispositions, puis à instrumenter les fissures avec des jauges. En l'absence d'évolution sur un cycle complet de quatre saisons, les injections de sol pourraient être évitées. Cette stratégie est à discuter avec le géotechnicien.",
    "Dans le cadre de la même intervention, le géotechnicien réalisera une mission G2 AVP pour les prescriptions relatives aux dallages neufs en béton armé.",
    "Nous préconisons de reprendre le jointoiement des maçonneries en mortier de chaux et de traiter les fissures après l'éventuel confortement des sols, afin d'assurer des ouvrages pérennes.",
  ]],
  ['Bois', ["Nous recommandons un diagnostic sanitaire des bois destinés à être conservés."]],
  ['Programme et réglementation', [
    "L'architecte prévoit de concevoir la maison et l'étable comme des habitations de 1ère famille fonctionnant de manière indépendante, afin d'éviter un classement en ERP de 5e catégorie, qui entraînerait des exigences importantes en matière de sécurité incendie et d'accessibilité PMR. Un classement ERP aurait un impact significatif sur le coût des travaux.",
    "Une attention particulière devra être portée à l'assainissement non collectif, compte tenu de l'augmentation de la capacité d'accueil.",
  ]],
  ['Acoustique', ["Les maîtres d'ouvrage n'ont pas d'exigence acoustique particulière."]],
  ['Performance énergétique', [
    "Les maîtres d'ouvrage n'ont pas d'exigence thermique particulière. Nous conseillons de se positionner sur la performance énergétique et le confort d'été, et en particulier sur le système de chauffage futur. Pour rappel, l'installation d'une chaudière fioul neuve est interdite, y compris en remplacement. L'installation d'une pompe à chaleur peut être envisagée pour l'étable, voire aussi pour la maison. Son coût est à anticiper.",
    "La performance thermique des bâtiments doit également être définie. Nous recommandons de viser au minimum une étiquette DPE D, voire C, compte tenu des contraintes réglementaires prévues à l'horizon 2034 et des économies d'énergie en exploitation.",
  ]],
  ["Confort d'été", ["Nous suggérons de prévoir des protections solaires extérieures sur les façades sud, est et ouest, ainsi que des brasseurs d'air. Un puits canadien pourrait permettre de rafraîchir l'air à moindre coût, et une ventilation double flux peut également être envisagée. Nous recommandons de faire appel à un BET environnement pour un conseil plus précis et quantifié sur ces différentes options."]],
];
const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Différentes structures HTML possibles du même texte (éditeur, collage Word/mail, insertText…).
export const PIERRE_VARIANTS = {
  flat: PIERRE_SECTIONS.map(([t, ps]) => `<div><strong>${esc(t)}</strong></div>${ps.map(p => `<div>${esc(p)}</div>`).join('')}`).join(''),
  oneDivBr: `<div>${PIERRE_SECTIONS.map(([t, ps]) => `<strong>${esc(t)}</strong><br>${ps.map(esc).join('<br>')}`).join('<br>')}</div>`,
  nested: `<div>${PIERRE_SECTIONS.map(([t, ps]) => `<div><div><b>${esc(t)}</b></div>${ps.map(p => `<div>${esc(p)}</div>`).join('')}</div>`).join('')}</div>`,
  rawNewlines: `<div>${PIERRE_SECTIONS.map(([t, ps]) => `<strong>${esc(t)}</strong>\n ${ps.map(esc).join('\n')}`).join('\n')}</div>`,
  bareBr: PIERRE_SECTIONS.map(([t, ps]) => `<strong>${esc(t)}</strong><br>${ps.map(esc).join('<br>')}`).join('<br>'),
};
