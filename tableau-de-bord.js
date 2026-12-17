'use strict';
/* tableau-de-bord.js : filtre par étape et visionneuse des figures. */

(function () {
  // La barre de filtres colle juste sous l'en-tête, dont la hauteur varie selon l'écran
  const entete = document.querySelector('.entete');
  const majHauteur = () => document.documentElement.style.setProperty('--haut-entete', `${entete.offsetHeight}px`);
  majHauteur();
  window.addEventListener('resize', majHauteur);

  const puces = Array.from(document.querySelectorAll('.puce'));
  const etapes = Array.from(document.querySelectorAll('.etape'));

  // ---- Filtre par étape
  function filtrer(filtre) {
    for (const p of puces) {
      const actif = p.dataset.filtre === filtre;
      p.classList.toggle('actif', actif);
      p.setAttribute('aria-pressed', String(actif));
    }
    for (const e of etapes) e.hidden = filtre !== 'tout' && e.dataset.etape !== filtre;
    if (filtre !== 'tout') {
      const cible = etapes.find(e => e.dataset.etape === filtre);
      if (cible) cible.scrollIntoView({ block: 'start' });
    }
  }
  for (const p of puces) p.addEventListener('click', () => filtrer(p.dataset.filtre));

  // ---- Visionneuse
  const vis = document.getElementById('visionneuse');
  const visImg = document.getElementById('vis-img');
  const visTitre = document.getElementById('vis-titre');
  const visLegende = document.getElementById('vis-legende');
  let liste = [];
  let index = 0;

  function figuresVisibles() {
    return Array.from(document.querySelectorAll('.carte-fig')).filter(f => !f.closest('.etape[hidden]'));
  }

  function montrer(i) {
    index = (i + liste.length) % liste.length;
    const fig = liste[index];
    const img = fig.querySelector('img');
    const titre = fig.querySelector('figcaption b');
    visImg.src = fig.dataset.src;
    visImg.alt = img.alt;
    visTitre.textContent = titre ? titre.textContent : '';
    const cap = fig.querySelector('figcaption').cloneNode(true);
    const b = cap.querySelector('b');
    if (b) b.remove();
    visLegende.textContent = `${cap.textContent.trim()}  (${index + 1} / ${liste.length})`;
  }

  function ouvrir(fig) {
    liste = figuresVisibles();
    montrer(liste.indexOf(fig));
    if (typeof vis.showModal === 'function') vis.showModal();
    else window.open(fig.dataset.src, '_blank');   // navigateurs sans <dialog>
  }

  for (const fig of document.querySelectorAll('.carte-fig')) {
    fig.tabIndex = 0;
    fig.setAttribute('role', 'button');
    fig.addEventListener('click', () => ouvrir(fig));
    fig.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ouvrir(fig); }
    });
  }

  document.getElementById('vis-fermer').addEventListener('click', () => vis.close());
  document.getElementById('vis-prec').addEventListener('click', () => montrer(index - 1));
  document.getElementById('vis-suiv').addEventListener('click', () => montrer(index + 1));
  vis.addEventListener('click', e => { if (e.target === vis) vis.close(); });   // clic sur le fond
  vis.addEventListener('keydown', e => {
    if (e.key === 'ArrowLeft') montrer(index - 1);
    else if (e.key === 'ArrowRight') montrer(index + 1);
  });

  // Balayage gauche / droite sur téléphone
  let xDepart = null;
  visImg.addEventListener('touchstart', e => { xDepart = e.touches[0].clientX; }, { passive: true });
  visImg.addEventListener('touchend', e => {
    if (xDepart === null) return;
    const dx = e.changedTouches[0].clientX - xDepart;
    if (Math.abs(dx) > 50) montrer(index + (dx < 0 ? 1 : -1));
    xDepart = null;
  });
})();
