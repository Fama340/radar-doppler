'use strict';
/*
 * app.js : interface, audio (porteuse 19 kHz + son de retour), affichage.
 * Le traitement du signal est dans radar-worklet.js (chargé avant ce fichier),
 * qui fournit aussi RADAR, SuiviProximite et testerChaine pour la page.
 */

const REGLAGES_DEFAUT = {
  f0: 19000,            // Hz
  niveauPorteuse: 0.5,  // amplitude de la porteuse (tonalite() du Python : 0,5)
  sensibilite: 1,
  volumeMax: 0.6,
  typeSon: 'alarme',
  snrSim: 15,           // dB
};

const SON = {
  F_BASE: 330,          // Hz, hauteur au niveau 0
  MONTEE_HAUTEUR: 0.5,  // +50 % de hauteur au niveau 1 (330 -> 495 Hz)
  F_FILTRE: 2200,       // passe-bas : rien du son de retour ne doit approcher 17-21 kHz
  VOLUME_ABSOLU: 0.35,  // plafond du gain (laisse de la place à la porteuse)
  TAU_GAIN: 0.05,       // s
  TAU_COUPURE: 0.15,    // s, coupure en douceur quand le niveau retombe à zéro
  SEUIL_SILENCE: 0.01,
  // Mode « alarme » (radar de recul) : bips en onde carrée, de plus en plus
  // rapides et aigus à l'approche, son continu tout près.
  ALARME: {
    F_BASE: 880,          // Hz au niveau 0 (880 -> 1500 Hz au niveau 1)
    MONTEE_HAUTEUR: 0.7,
    CADENCE_MIN: 2.5,     // bips par seconde au niveau ~0
    CADENCE_MAX: 12,      // bips par seconde juste avant le son continu
    SEUIL_CONTINU: 0.85,  // au-delà : son continu
  },
};

const RAMPE_PORTEUSE = 0.3;    // s, montée / descente douce de la porteuse
const MAINTIEN_GESTE = 0.45;   // s, durée d'affichage de la direction après le dernier geste

// ------------------------------------------------------------------ Éléments
const $ = id => document.getElementById(id);
const el = {
  etat: $('etat'), messages: $('messages'),
  radar: $('radar'), niveauPct: $('niveau-pct'), accueil: $('accueil'),
  calib: $('calib'), calibSous: $('calib-sous'), calibProg: $('calib-prog'),
  carteDirection: $('carte-direction'), direction: $('direction'),
  vitesse: $('vitesse'), vitesseVraie: $('vitesse-vraie'),
  jaugeVal: $('jauge-val'), jaugeRempli: $('jauge-rempli'),
  spectro: $('spectro'),
  btnReglages: $('btn-reglages'), btnSim: $('btn-sim'), btnDemarrer: $('btn-demarrer'),
  voile: $('voile'), reglages: $('reglages'), btnFermer: $('btn-fermer'),
  rF0: $('r-f0'), rPorteuse: $('r-porteuse'), rSensibilite: $('r-sensibilite'),
  rVolume: $('r-volume'), rSon: $('r-son'), rSnr: $('r-snr'),
  valF0: $('val-f0'), valPorteuse: $('val-porteuse'), valSensibilite: $('val-sensibilite'),
  valVolume: $('val-volume'), valSnr: $('val-snr'),
  btnRecalibrer: $('btn-recalibrer'), btnTest: $('btn-test'),
  testResultat: $('test-resultat'), testTitre: $('test-titre'), testListe: $('test-liste'),
  testCourbe: $('test-courbe'), diagnostic: $('diagnostic'),
};

// ------------------------------------------------------------------ État
const app = {
  mode: 'arret',         // 'arret' | 'micro' | 'simulation'
  occupe: false,
  ctx: null, flux: null, source: null, noeud: null, muet: null,
  porteuse: null, retour: null,
  reglages: chargerReglages(),
  suivi: new SuiviProximite(),
  calibre: false, calibDebut: 0, infoPorteuse: null, infoCalib: null,
  niveau: 0, niveauAffiche: 0,
  v: 0, vAffiche: 0, vVrai: null,
  direction: 'immobile', tGeste: 0,
  colonnes: [],
  derniereTrame: null,
  porteuseBasseDepuis: 0, alertePorteuse: false,
  micro: null,
  wakeLock: null,
  historique: [],        // dernières trames (débogage et vérification)
};
app.suivi.sensibilite = app.reglages.sensibilite;

function chargerReglages() {
  try {
    const r = JSON.parse(localStorage.getItem('radar-doppler-reglages') || '{}');
    return Object.assign({}, REGLAGES_DEFAUT, r);
  } catch (e) {
    return Object.assign({}, REGLAGES_DEFAUT);
  }
}
function sauverReglages() {
  try { localStorage.setItem('radar-doppler-reglages', JSON.stringify(app.reglages)); } catch (e) { /* stockage indisponible */ }
}

const fmt = (x, d = 2) => x.toFixed(d).replace('.', ',');
const fmtMilliers = x => Math.round(x).toLocaleString('fr-FR');
const attendre = ms => new Promise(r => setTimeout(r, ms));

/** Seuil de détection (rapport pic / médiane) en fonction de la sensibilité. */
function seuilDetection() {
  return Math.min(90, Math.max(8, RADAR.SEUIL / app.reglages.sensibilite));
}
function configDSP() {
  return { f0Nominale: app.reglages.f0, seuil: seuilDetection() };
}

// ------------------------------------------------------------------ Messages
function afficherMessage(type, titre, texte, conseils = [], id = null) {
  if (id) retirerMessage(id);
  const div = document.createElement('div');
  div.className = `message ${type}`;
  div.setAttribute('role', type === 'erreur' ? 'alert' : 'status');
  if (id) div.dataset.id = id;
  const t = document.createElement('strong');
  t.textContent = titre;
  div.appendChild(t);
  if (texte) div.appendChild(document.createTextNode(texte));
  if (conseils.length) {
    const ul = document.createElement('ul');
    for (const c of conseils) {
      const li = document.createElement('li');
      li.textContent = c;
      ul.appendChild(li);
    }
    div.appendChild(ul);
  }
  const b = document.createElement('button');
  b.className = 'fermer';
  b.setAttribute('aria-label', 'Fermer le message');
  b.textContent = '×';
  b.onclick = () => div.remove();
  div.appendChild(b);
  el.messages.prepend(div);
  while (el.messages.children.length > 3) el.messages.lastChild.remove();
}
function retirerMessage(id) {
  const m = el.messages.querySelector(`[data-id="${id}"]`);
  if (m) m.remove();
}
function effacerMessages() { el.messages.textContent = ''; }

function erreurMicro(e) {
  const nom = e && e.name;
  if (nom === 'NotAllowedError' || nom === 'SecurityError' || nom === 'PermissionDeniedError') {
    afficherMessage('erreur', 'Accès au micro refusé.',
      ' Le radar a besoin du micro pour capter l\'écho.', [
        'Autorisez le micro pour ce site (icône à gauche de l\'adresse), puis réessayez.',
        'Sur téléphone : vérifiez aussi l\'autorisation du navigateur dans les réglages du système.',
        'Vous pouvez essayer l\'appli sans micro avec le bouton « Simulation ».',
      ], 'micro');
  } else if (nom === 'NotFoundError' || nom === 'OverconstrainedError' || nom === 'DevicesNotFoundError') {
    afficherMessage('erreur', 'Aucun micro trouvé.', ' Branchez ou activez un micro, puis réessayez.', [], 'micro');
  } else if (nom === 'NotReadableError' || nom === 'AbortError' || nom === 'TrackStartError') {
    afficherMessage('erreur', 'Micro indisponible.',
      ' Il est sans doute utilisé par une autre application (appel, dictaphone, visio). Fermez-la et réessayez.', [], 'micro');
  } else {
    afficherMessage('erreur', 'Impossible d\'ouvrir le micro.', ` ${e && e.message ? e.message : String(e)}`, [], 'micro');
  }
}

// ------------------------------------------------------------------ Démarrage / arrêt
async function demarrer(simulation) {
  if (app.occupe) return;
  if (app.mode !== 'arret') await arreter();
  effacerMessages();

  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) {
    afficherMessage('erreur', 'Navigateur non compatible.', ' La Web Audio API n\'est pas disponible. Utilisez une version récente de Chrome, Edge, Firefox ou Safari.');
    return;
  }
  if (!simulation) {
    if (!window.isSecureContext) {
      afficherMessage('erreur', 'Contexte non sécurisé : le micro est bloqué.',
        ' Les navigateurs n\'autorisent le micro qu\'en HTTPS ou sur localhost.', [
          `Adresse actuelle : ${location.protocol}//${location.host || '(fichier local)'}`,
          'Sur ordinateur : lancez « python -m http.server 8000 » et ouvrez http://localhost:8000.',
          'Sur téléphone : ouvrez l\'appli via une adresse HTTPS (voir le README).',
          'Le bouton « Simulation » fonctionne sans micro.',
        ], 'contexte');
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      afficherMessage('erreur', 'Micro non accessible.', ' Ce navigateur ne permet pas l\'accès au micro (getUserMedia absent).');
      return;
    }
  }

  app.occupe = true;
  majBoutons();
  let ctx = null, flux = null;
  try {
    // Création dans le geste de l'utilisateur (obligatoire sur mobile)
    try { ctx = new AC({ sampleRate: 48000, latencyHint: 'interactive' }); }
    catch (e) { ctx = new AC({ latencyHint: 'interactive' }); }
    ctx.resume();
    if (!ctx.audioWorklet) throw Object.assign(new Error('AudioWorklet non pris en charge par ce navigateur.'), { nom: 'worklet' });

    if (!simulation) {
      try {
        flux = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: false, noiseSuppression: false, autoGainControl: false,
            channelCount: 1, sampleRate: { ideal: 48000 },
          },
          video: false,
        });
      } catch (e) {
        await ctx.close().catch(() => {});
        erreurMicro(e);
        return;
      }
    }

    try {
      await ctx.audioWorklet.addModule('radar-worklet.js');
    } catch (e) {
      throw Object.assign(new Error(location.protocol === 'file:'
        ? 'Ouvrez l\'appli via un serveur local (python -m http.server 8000) et non en double-cliquant sur index.html.'
        : `Le module de traitement radar-worklet.js n'a pas pu être chargé (${e.message}).`), { nom: 'module' });
    }

    let source = null;
    if (flux) {
      try {
        source = ctx.createMediaStreamSource(flux);
      } catch (e) {
        // Firefox refuse un micro dont la fréquence diffère de celle du contexte :
        // on recrée le contexte à la fréquence native.
        await ctx.close().catch(() => {});
        ctx = new AC({ latencyHint: 'interactive' });
        ctx.resume();
        await ctx.audioWorklet.addModule('radar-worklet.js');
        source = ctx.createMediaStreamSource(flux);
      }
    }

    if (app.reglages.f0 + RADAR.DEMI_BANDE > ctx.sampleRate / 2) {
      afficherMessage('avertissement', 'Fréquence d\'échantillonnage limite.',
        ` Le contexte audio tourne à ${fmtMilliers(ctx.sampleRate)} Hz : une porteuse plus basse (17-18 kHz) est conseillée.`);
    }

    const noeud = new AudioWorkletNode(ctx, 'radar-doppler', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      processorOptions: { simulation, config: configDSP(), sim: { snrDb: app.reglages.snrSim, f0: app.reglages.f0 } },
    });
    noeud.port.onmessage = e => recevoir(e.data);
    noeud.onprocessorerror = () => {
      afficherMessage('erreur', 'Le traitement audio s\'est arrêté.', ' Une erreur est survenue dans le module de traitement. Relancez l\'appli.');
      arreter();
    };
    if (source) source.connect(noeud);
    // Sortie muette : garantit que le navigateur fait tourner le nœud.
    const muet = ctx.createGain();
    muet.gain.value = 0;
    noeud.connect(muet);
    muet.connect(ctx.destination);

    Object.assign(app, { ctx, flux, source, noeud, muet, mode: simulation ? 'simulation' : 'micro' });
    if (!simulation) creerPorteuse();
    creerRetour();
    if (flux) verifierMicro(flux);
    if (ctx.state !== 'running') await ctx.resume().catch(() => {});
    if (ctx.state !== 'running') {
      afficherMessage('avertissement', 'Le son est en pause.', ' Touchez l\'écran pour l\'activer.', [], 'pause');
      const relancer = () => { ctx.resume(); retirerMessage('pause'); };
      document.addEventListener('pointerdown', relancer, { once: true });
    }
    debutCalibration();
    demanderEcranAllume();
  } catch (e) {
    if (flux) flux.getTracks().forEach(t => t.stop());
    if (ctx) ctx.close().catch(() => {});
    app.ctx = null; app.flux = null; app.noeud = null; app.mode = 'arret';
    afficherMessage('erreur', 'Démarrage impossible.', ` ${e.message || e}`);
  } finally {
    app.occupe = false;
    majBoutons();
    majDiagnostic();
  }
}

async function arreter() {
  if (app.mode === 'arret' || !app.ctx) return;
  app.occupe = true;
  const { ctx, noeud, flux, porteuse, retour } = app;
  const t = ctx.currentTime;
  if (porteuse) {
    const g = porteuse.gain.gain;
    g.cancelScheduledValues(t);
    g.setValueAtTime(g.value, t);
    g.linearRampToValueAtTime(0, t + 0.15);
  }
  if (retour) {
    retour.gain.gain.cancelScheduledValues(t);
    retour.gain.gain.setTargetAtTime(0, t, 0.04);
  }
  app.mode = 'arret';
  majBoutons();
  await attendre(220);
  try { noeud.port.postMessage({ type: 'stop' }); } catch (e) { /* déjà arrêté */ }
  try { noeud.disconnect(); } catch (e) { /* idem */ }
  if (flux) flux.getTracks().forEach(tr => tr.stop());
  await ctx.close().catch(() => {});
  Object.assign(app, {
    ctx: null, flux: null, source: null, noeud: null, muet: null, porteuse: null, retour: null,
    calibre: false, infoPorteuse: null, infoCalib: null, niveau: 0, v: 0, vVrai: null,
    direction: 'immobile', derniereTrame: null, alertePorteuse: false, porteuseBasseDepuis: 0, micro: null,
  });
  app.suivi.reinitialiser();
  el.calib.hidden = true;
  el.vitesseVraie.textContent = '';
  libererEcran();
  app.occupe = false;
  majBoutons();
  majDiagnostic();
}

function creerPorteuse() {
  const ctx = app.ctx;
  const osc = ctx.createOscillator();
  osc.type = 'sine';
  osc.frequency.value = app.reglages.f0;
  const gain = ctx.createGain();
  gain.gain.value = 0;
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start();
  const t = ctx.currentTime;
  gain.gain.setValueAtTime(0, t);
  gain.gain.linearRampToValueAtTime(app.reglages.niveauPorteuse, t + RAMPE_PORTEUSE);
  app.porteuse = { osc, gain };
}

function creerRetour() {
  const ctx = app.ctx;
  const osc = ctx.createOscillator();
  osc.frequency.value = SON.F_BASE;
  // Hacheur : gain modulé par un oscillateur carré basse fréquence (bips).
  // Son gain vaut base + profondeur × carré(t) : 0,5 + 0,5 × ±1 -> 0 ou 1.
  const hacheur = ctx.createGain();
  const lfo = ctx.createOscillator();
  lfo.type = 'square';
  lfo.frequency.value = SON.ALARME.CADENCE_MIN;
  const profondeur = ctx.createGain();
  lfo.connect(profondeur);
  profondeur.connect(hacheur.gain);
  // Deux passe-bas en cascade APRÈS le hacheur : les fronts des bips et les
  // harmoniques de l'onde carrée sont atténués d'environ 75 dB à 19 kHz,
  // pour ne pas polluer la bande de la porteuse.
  const filtre = ctx.createBiquadFilter();
  filtre.type = 'lowpass';
  filtre.frequency.value = SON.F_FILTRE;
  filtre.Q.value = 0.7;
  const filtre2 = ctx.createBiquadFilter();
  filtre2.type = 'lowpass';
  filtre2.frequency.value = SON.F_FILTRE;
  filtre2.Q.value = 0.7;
  const gain = ctx.createGain();
  gain.gain.value = 0;
  osc.connect(hacheur);
  hacheur.connect(filtre);
  filtre.connect(filtre2);
  filtre2.connect(gain);
  gain.connect(ctx.destination);
  osc.start();
  lfo.start();
  app.retour = { osc, hacheur, lfo, profondeur, filtre, filtre2, gain };
  appliquerTypeSon();
}

// Règle l'onde et le hacheur selon le type de son choisi.
function appliquerTypeSon() {
  const r = app.retour;
  if (!r) return;
  const alarme = app.reglages.typeSon === 'alarme';
  r.osc.type = alarme ? 'square' : app.reglages.typeSon;
  const t = app.ctx.currentTime;
  r.hacheur.gain.setValueAtTime(alarme ? 0.5 : 1, t);
  r.profondeur.gain.setValueAtTime(alarme ? 0.5 : 0, t);
}

function verifierMicro(flux) {
  const piste = flux.getAudioTracks()[0];
  const r = piste && piste.getSettings ? piste.getSettings() : {};
  app.micro = r;
  const actifs = [];
  if (r.echoCancellation === true) actifs.push('annulation d\'écho');
  if (r.noiseSuppression === true) actifs.push('réduction de bruit');
  if (r.autoGainControl === true) actifs.push('gain automatique');
  if (actifs.length) {
    afficherMessage('avertissement', 'Traitements audio encore actifs.',
      ` Le navigateur a laissé actif : ${actifs.join(', ')}. La porteuse risque d'être atténuée.`,
      ['Essayez un autre navigateur (Chrome ou Firefox) ou désactivez les effets audio du système.'], 'traitements');
  }
}

function debutCalibration() {
  app.calibre = false;
  app.infoPorteuse = null;
  app.infoCalib = null;
  app.calibDebut = performance.now();
  app.suivi.reinitialiser();
  app.alertePorteuse = false;
  el.calib.hidden = false;
  el.calibSous.textContent = 'Mesure de la porteuse…';
  majEtat();
}

function recalibrer() {
  if (app.mode === 'arret') return;
  app.noeud.port.postMessage({ type: 'recalibrer' });
  debutCalibration();
}

// ------------------------------------------------------------------ Messages du worklet
function recevoir(m) {
  if (app.mode === 'arret') return;
  if (m.type === 'porteuse') {
    app.infoPorteuse = m;
    el.calibSous.textContent = 'Mesure du bruit au repos…';
    if (app.mode === 'micro') signalerMarge(m);
    majDiagnostic();
  } else if (m.type === 'calibre') {
    app.infoCalib = m;
    app.calibre = true;
    app.calibDebut = 0;
    el.calib.hidden = true;
    majEtat();
    majDiagnostic();
  } else if (m.type === 'trame') {
    traiterTrame(m);
  }
}

function signalerMarge(m) {
  const conseils = [
    'Rapprochez le micro du haut-parleur (ou posez l\'appareil à plat).',
    'Montez le volume de l\'appareil (30 à 60 %).',
    'Désactivez les effets audio du système (amélioration, annulation d\'écho).',
    'Essayez une porteuse plus basse (17-18 kHz) dans les réglages.',
  ];
  if (!m.captee) {
    afficherMessage('erreur', `Porteuse ${fmt(app.reglages.f0 / 1000, 1)} kHz non captée (marge ${fmt(m.marge, 1)} dB).`,
      ' Le haut-parleur ou le micro ne passe peut-être pas cette fréquence.', conseils, 'marge');
  } else if (m.marge < RADAR.MARGE_OK) {
    afficherMessage('avertissement', `Porteuse faible : ${fmt(m.marge, 1)} dB au-dessus du bruit (moins de 15 dB).`,
      ' La détection risque d\'être peu fiable.', conseils.slice(0, 3), 'marge');
  } else {
    retirerMessage('marge');
  }
}

function traiterTrame(m) {
  app.colonnes.push(m.colonne);
  if (app.colonnes.length > 8) app.colonnes.shift();
  if (m.calib) return;

  const dt = RADAR.NPERSEG * (1 - RADAR.RECOUVREMENT) / (app.infoCalib ? app.infoCalib.fsd : 1000);
  app.niveau = app.suivi.maj(m.v, m.eDb, dt);
  app.v = m.v;
  app.vVrai = m.vVrai === undefined ? null : m.vVrai;
  app.derniereTrame = m;
  const maintenant = performance.now();
  if (m.geste) {
    app.direction = m.geste === 'APPROCHE' ? 'approche' : 'eloignement';
    app.tGeste = maintenant;
  } else if (maintenant - app.tGeste > MAINTIEN_GESTE * 1000) {
    app.direction = 'immobile';
  }
  app.historique.push({ t: m.t, ts: m.tScenario, v: m.v, vVrai: m.vVrai, niveau: app.niveau, eDb: m.eDb });
  if (app.historique.length > 600) app.historique.shift();

  majSon();
  surveillerPorteuse(m, maintenant);
}

function majSon() {
  const r = app.retour;
  if (!r) return;
  const t = app.ctx.currentTime, n = app.niveau;
  if (n < SON.SEUIL_SILENCE) {
    r.gain.gain.setTargetAtTime(0, t, SON.TAU_COUPURE);
  } else {
    if (app.reglages.typeSon === 'alarme') {
      const A = SON.ALARME;
      // Volume moins progressif qu'en mode doux : l'alerte s'entend dès le début.
      const g = SON.VOLUME_ABSOLU * app.reglages.volumeMax * (0.35 + 0.65 * n);
      r.gain.gain.setTargetAtTime(g, t, SON.TAU_GAIN);
      r.osc.frequency.setTargetAtTime(A.F_BASE * (1 + A.MONTEE_HAUTEUR * n), t, 0.05);
      const continu = n >= A.SEUIL_CONTINU;
      const cadence = A.CADENCE_MIN + (A.CADENCE_MAX - A.CADENCE_MIN) * Math.min(1, n / A.SEUIL_CONTINU);
      r.lfo.frequency.setTargetAtTime(cadence, t, 0.05);
      r.hacheur.gain.setTargetAtTime(continu ? 1 : 0.5, t, 0.02);
      r.profondeur.gain.setTargetAtTime(continu ? 0 : 0.5, t, 0.02);
    } else {
      const g = SON.VOLUME_ABSOLU * app.reglages.volumeMax * Math.pow(n, 1.5);
      r.gain.gain.setTargetAtTime(g, t, SON.TAU_GAIN);
      r.osc.frequency.setTargetAtTime(SON.F_BASE * (1 + SON.MONTEE_HAUTEUR * n), t, 0.08);
    }
  }
}

function surveillerPorteuse(m, maintenant) {
  if (app.mode !== 'micro') return;
  if (m.porteuseDb < -12) {
    if (!app.porteuseBasseDepuis) app.porteuseBasseDepuis = maintenant;
    if (!app.alertePorteuse && maintenant - app.porteuseBasseDepuis > 1500) {
      app.alertePorteuse = true;
      afficherMessage('avertissement', 'La porteuse a fortement baissé.',
        ' Le volume a peut-être changé ou le micro est masqué.', ['Vérifiez le volume, puis touchez « Recalibrer » dans les réglages.'], 'porteuse-perdue');
    }
  } else {
    app.porteuseBasseDepuis = 0;
  }
}

// ------------------------------------------------------------------ Interface
function majBoutons() {
  const marche = app.mode !== 'arret';
  el.btnDemarrer.textContent = app.mode === 'micro' ? 'Arrêter' : 'Démarrer';
  el.btnDemarrer.classList.toggle('arreter', app.mode === 'micro');
  el.btnSim.textContent = app.mode === 'simulation' ? 'Arrêter la simulation' : 'Simulation';
  el.btnSim.classList.toggle('actif', app.mode === 'simulation');
  el.btnDemarrer.disabled = app.occupe;
  el.btnSim.disabled = app.occupe;
  el.btnRecalibrer.disabled = !marche;
  el.accueil.classList.toggle('cache', marche);
  majEtat();
}

function majEtat() {
  let etat = 'arret', texte = 'Arrêté';
  if (app.occupe && app.mode === 'arret') { etat = 'calibration'; texte = app.ctx ? 'Arrêt…' : 'Démarrage…'; }
  else if (app.mode !== 'arret' && !app.calibre) { etat = 'calibration'; texte = 'Calibration'; }
  else if (app.mode === 'micro') { etat = 'actif'; texte = 'Actif'; }
  else if (app.mode === 'simulation') { etat = 'simulation'; texte = 'Simulation'; }
  el.etat.dataset.etat = etat;
  el.etat.textContent = texte;
}

function majDiagnostic() {
  const lignes = [];
  const ajouter = (k, v) => lignes.push([k, v]);
  ajouter('Mode', { arret: 'arrêté', micro: 'micro', simulation: 'simulation' }[app.mode]);
  if (app.ctx) ajouter('Fréquence d\'échantillonnage', `${fmtMilliers(app.ctx.sampleRate)} Hz`);
  ajouter('Porteuse émise', `${fmtMilliers(app.reglages.f0)} Hz`);
  if (app.infoPorteuse) {
    ajouter('Porteuse mesurée', `${fmt(app.infoPorteuse.f0, 1)} Hz`);
    ajouter('Marge de la porteuse', `${fmt(app.infoPorteuse.marge, 1)} dB`);
  }
  ajouter('Seuil pic / médiane', fmt(seuilDetection(), 1));
  if (app.micro) {
    const oui = b => (b === true ? 'actif' : b === false ? 'coupé' : 'inconnu');
    ajouter('Annulation d\'écho', oui(app.micro.echoCancellation));
    ajouter('Réduction de bruit', oui(app.micro.noiseSuppression));
    ajouter('Gain automatique', oui(app.micro.autoGainControl));
  }
  ajouter('Contexte sécurisé', window.isSecureContext ? 'oui' : 'non (micro bloqué)');
  el.diagnostic.textContent = '';
  for (const [k, v] of lignes) {
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = v;
    el.diagnostic.append(dt, dd);
  }
}

function ouvrirReglages(ouvrir) {
  el.reglages.classList.toggle('ouvert', ouvrir);
  el.voile.classList.toggle('visible', ouvrir);
  el.reglages.setAttribute('aria-hidden', String(!ouvrir));
  el.btnReglages.setAttribute('aria-expanded', String(ouvrir));
  if (ouvrir) majDiagnostic();
}

function afficherReglages() {
  const r = app.reglages;
  el.rF0.value = r.f0; el.valF0.textContent = `${fmtMilliers(r.f0)} Hz`;
  el.rPorteuse.value = r.niveauPorteuse; el.valPorteuse.textContent = `${Math.round(r.niveauPorteuse * 100)} %`;
  el.rSensibilite.value = r.sensibilite; el.valSensibilite.textContent = fmt(r.sensibilite, 1);
  el.rVolume.value = r.volumeMax; el.valVolume.textContent = `${Math.round(r.volumeMax * 100)} %`;
  el.rSon.value = r.typeSon;
  el.rSnr.value = r.snrSim; el.valSnr.textContent = `${r.snrSim} dB`;
}

function brancherReglages() {
  el.rF0.addEventListener('input', () => { el.valF0.textContent = `${fmtMilliers(+el.rF0.value)} Hz`; });
  el.rF0.addEventListener('change', () => {
    app.reglages.f0 = +el.rF0.value;
    sauverReglages();
    if (app.mode === 'arret') return;
    if (app.porteuse) app.porteuse.osc.frequency.setTargetAtTime(app.reglages.f0, app.ctx.currentTime, 0.02);
    app.noeud.port.postMessage({ type: 'config', config: configDSP() });
    debutCalibration();   // la chaîne se recalibre sur la nouvelle fréquence
  });
  el.rPorteuse.addEventListener('input', () => {
    app.reglages.niveauPorteuse = +el.rPorteuse.value;
    el.valPorteuse.textContent = `${Math.round(app.reglages.niveauPorteuse * 100)} %`;
    sauverReglages();
    if (app.porteuse) app.porteuse.gain.gain.setTargetAtTime(app.reglages.niveauPorteuse, app.ctx.currentTime, 0.1);
  });
  el.rSensibilite.addEventListener('input', () => {
    app.reglages.sensibilite = +el.rSensibilite.value;
    el.valSensibilite.textContent = fmt(app.reglages.sensibilite, 1);
    app.suivi.sensibilite = app.reglages.sensibilite;
    sauverReglages();
    if (app.noeud) app.noeud.port.postMessage({ type: 'config', config: { seuil: seuilDetection() } });
    majDiagnostic();
  });
  el.rVolume.addEventListener('input', () => {
    app.reglages.volumeMax = +el.rVolume.value;
    el.valVolume.textContent = `${Math.round(app.reglages.volumeMax * 100)} %`;
    sauverReglages();
  });
  el.rSon.addEventListener('change', () => {
    app.reglages.typeSon = el.rSon.value;
    sauverReglages();
    appliquerTypeSon();
  });
  el.rSnr.addEventListener('input', () => { el.valSnr.textContent = `${el.rSnr.value} dB`; });
  el.rSnr.addEventListener('change', () => {
    app.reglages.snrSim = +el.rSnr.value;
    sauverReglages();
    if (app.noeud) app.noeud.port.postMessage({ type: 'config', sim: { snrDb: app.reglages.snrSim } });
  });
}

async function demanderEcranAllume() {
  try {
    if ('wakeLock' in navigator) app.wakeLock = await navigator.wakeLock.request('screen');
  } catch (e) { /* facultatif */ }
}
function libererEcran() {
  if (app.wakeLock) { app.wakeLock.release().catch(() => {}); app.wakeLock = null; }
}

// ------------------------------------------------------------------ Test automatique
function lancerTest() {
  el.btnTest.disabled = true;
  el.testResultat.hidden = false;
  el.testTitre.className = 'test-titre';
  el.testTitre.textContent = 'Test en cours (11 s de signal simulé)…';
  el.testListe.textContent = '';
  // Laisse le navigateur afficher le message avant le calcul
  setTimeout(() => {
    let r;
    try {
      r = testerChaine({ fs: 48000, f0: app.reglages.f0, snrDb: app.reglages.snrSim });
    } catch (e) {
      el.testTitre.className = 'test-titre echec';
      el.testTitre.textContent = `Le test a échoué : ${e.message}`;
      el.btnTest.disabled = false;
      return;
    }
    afficherTest(r);
    el.btnTest.disabled = false;
  }, 30);
}

function afficherTest(r) {
  const reussis = r.verifs.filter(v => v.ok).length;
  el.testTitre.className = `test-titre ${r.ok ? 'ok' : 'echec'}`;
  el.testTitre.textContent = `${r.ok ? 'Chaîne validée' : 'Chaîne en échec'} : ${reussis}/${r.verifs.length} contrôles, `
    + `erreur quadratique ${fmt(r.rmse, 3)} m/s (calcul ${Math.round(r.duree)} ms)`;
  el.testListe.textContent = '';
  for (const v of r.verifs) {
    const li = document.createElement('li');
    li.className = v.ok ? 'ok' : 'echec';
    const marque = document.createElement('span'); marque.className = 'marque'; marque.textContent = v.ok ? '✓' : '✗';
    const texte = document.createElement('span');
    texte.textContent = `${v.nom} `;
    const detail = document.createElement('span'); detail.className = 'detail'; detail.textContent = `(${v.detail})`;
    texte.appendChild(detail);
    li.append(marque, texte);
    el.testListe.appendChild(li);
  }
  dessinerCourbeTest(r);
  console.info('[Radar Doppler] test automatique', r.ok ? 'RÉUSSI' : 'ÉCHEC',
    r.verifs.map(v => `${v.ok ? '✓' : '✗'} ${v.nom} : ${v.detail}`).join('\n'));
  window.dernierTest = r;
}

function dessinerCourbeTest(r) {
  const cv = el.testCourbe, dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = cv.width = Math.round(cv.clientWidth * dpr), H = cv.height = Math.round(cv.clientHeight * dpr);
  const c = cv.getContext('2d');
  c.clearRect(0, 0, W, H);
  const D = r.dureeScenario, vMax = 1.2;
  const X = t => (t / D) * W, Y = v => H / 2 - (v / vMax) * (H / 2 - 6 * dpr);
  c.strokeStyle = 'rgba(148,163,255,0.18)';
  c.lineWidth = dpr;
  c.beginPath(); c.moveTo(0, Y(0)); c.lineTo(W, Y(0)); c.stroke();
  const tr = r.trames.filter(t => t.ts >= 0 && t.ts <= D);
  const tracer = (f, couleur, pointille) => {
    c.strokeStyle = couleur; c.lineWidth = 2 * dpr;
    c.setLineDash(pointille ? [5 * dpr, 4 * dpr] : []);
    c.beginPath();
    tr.forEach((t, i) => (i ? c.lineTo(X(t.ts), Y(f(t))) : c.moveTo(X(t.ts), Y(f(t)))));
    c.stroke();
  };
  tracer(t => t.niveau, '#a78bfa', false);
  tracer(t => t.vVrai, '#e7ecff', true);
  tracer(t => t.v, '#22d3ee', false);
  c.setLineDash([]);
}

// ------------------------------------------------------------------ Animation (60 fps)
const anim = {
  dpr: 1,
  radar: { ctx: el.radar.getContext('2d'), W: 0, H: 0, ondes: [], prochaine: 0, balayage: 0 },
  spectro: { ctx: el.spectro.getContext('2d', { alpha: false }), W: 0, H: 0, image: null },
  lut: construireLUT(),
  dernier: performance.now(),
  pctAffiche: -1, jaugeAffichee: -1, vTexte: '', dirAffichee: '', vVraieTexte: '',
};

function construireLUT() {
  // nuit -> violet -> cyan -> blanc
  const arrets = [[0, [5, 8, 24]], [0.3, [34, 22, 92]], [0.55, [124, 58, 237]], [0.8, [34, 211, 238]], [1, [230, 253, 255]]];
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let j = 0;
    while (j < arrets.length - 2 && t > arrets[j + 1][0]) j++;
    const [t0, c0] = arrets[j], [t1, c1] = arrets[j + 1];
    const u = (t - t0) / (t1 - t0);
    for (let k = 0; k < 3; k++) lut[i * 3 + k] = c0[k] + (c1[k] - c0[k]) * u;
  }
  return lut;
}

function redimensionner() {
  anim.dpr = Math.min(window.devicePixelRatio || 1, 2);
  const r = anim.radar, s = anim.spectro;
  r.W = el.radar.width = Math.max(1, Math.round(el.radar.clientWidth * anim.dpr));
  r.H = el.radar.height = Math.max(1, Math.round(el.radar.clientHeight * anim.dpr));
  s.W = el.spectro.width = Math.max(1, Math.round(el.spectro.clientWidth * anim.dpr));
  s.H = el.spectro.height = Math.max(1, Math.round(el.spectro.clientHeight * anim.dpr));
  s.ctx.fillStyle = '#050818';
  s.ctx.fillRect(0, 0, s.W, s.H);
  s.image = null;
}

function boucle(maintenant) {
  const dt = Math.min(0.1, (maintenant - anim.dernier) / 1000);
  anim.dernier = maintenant;

  // Lissage d'affichage (le son, lui, suit directement le niveau calculé)
  app.niveauAffiche += (app.niveau - app.niveauAffiche) * (1 - Math.exp(-dt / 0.1));
  app.vAffiche += (app.v - app.vAffiche) * (1 - Math.exp(-dt / 0.12));

  dessinerRadar(maintenant / 1000, dt);
  dessinerSpectro();
  majTextes();
  if (app.mode !== 'arret' && !app.calibre && app.calibDebut) {
    const p = Math.min(1, (maintenant - app.calibDebut) / (RADAR.DUREE_CALIB * 1000));
    el.calibProg.style.transform = `scaleX(${p})`;
  }
  requestAnimationFrame(boucle);
}

const COULEURS = { approche: '34,211,238', eloignement: '167,139,250', immobile: '99,140,255' };

function dessinerRadar(t, dt) {
  const r = anim.radar, c = r.ctx, W = r.W, H = r.H, dpr = anim.dpr;
  const cx = W / 2, cy = H / 2, R = Math.min(W, H) / 2 * 0.95;
  const n = app.niveauAffiche;
  const actif = app.mode !== 'arret';
  const coul = COULEURS[app.direction];
  c.clearRect(0, 0, W, H);

  // Grille
  c.lineWidth = dpr;
  c.strokeStyle = 'rgba(130,150,255,0.13)';
  for (let i = 1; i <= 4; i++) { c.beginPath(); c.arc(cx, cy, R * i / 4, 0, 2 * Math.PI); c.stroke(); }
  c.beginPath();
  c.moveTo(cx - R, cy); c.lineTo(cx + R, cy);
  c.moveTo(cx, cy - R); c.lineTo(cx, cy + R);
  c.stroke();

  // Balayage
  if (actif) {
    r.balayage = (r.balayage + dt * (0.9 + 2.4 * n)) % (2 * Math.PI);
    const a = r.balayage, parts = 14;
    for (let i = 0; i < parts; i++) {
      c.beginPath();
      c.moveTo(cx, cy);
      c.arc(cx, cy, R, a - (i + 1) * 0.05, a - i * 0.05);
      c.closePath();
      c.fillStyle = `rgba(34,211,238,${(0.11 * (1 - i / parts) * (0.45 + 0.55 * n)).toFixed(3)})`;
      c.fill();
    }
  }

  // Ondes concentriques : vers le centre à l'approche, vers l'extérieur sinon
  const versCentre = app.direction === 'approche';
  r.prochaine -= dt;
  if (r.prochaine <= 0) {
    r.ondes.push({ r: versCentre ? R : R * 0.16 });
    r.prochaine = actif ? 1.4 - 1.15 * n : 2.2;
    if (r.ondes.length > 24) r.ondes.shift();
  }
  const vitesse = R * (actif ? 0.22 + 0.8 * n : 0.12);
  c.lineWidth = (1.4 + 3.2 * n) * dpr;
  for (let i = r.ondes.length - 1; i >= 0; i--) {
    const o = r.ondes[i];
    o.r += (versCentre ? -1 : 1) * vitesse * dt;
    if (o.r > R || o.r < R * 0.14) { r.ondes.splice(i, 1); continue; }
    const pos = o.r / R;
    const alpha = (versCentre ? Math.min(1, (1 - pos) * 3) * pos : 1 - pos) * (actif ? 0.25 + 0.7 * n : 0.18);
    c.strokeStyle = `rgba(${coul},${alpha.toFixed(3)})`;
    c.beginPath();
    c.arc(cx, cy, o.r, 0, 2 * Math.PI);
    c.stroke();
  }

  // Cercle central qui pulse
  const freqPulse = 0.6 + 2.4 * n;
  const puls = 1 + (0.035 + 0.06 * n) * Math.sin(t * 2 * Math.PI * freqPulse);
  const rc = R * (0.2 + 0.2 * n) * puls;
  const lum = actif ? 0.35 + 0.65 * n : 0.25;
  const halo = c.createRadialGradient(cx, cy, rc * 0.6, cx, cy, rc * 2.3);
  halo.addColorStop(0, `rgba(34,211,238,${(0.42 * lum).toFixed(3)})`);
  halo.addColorStop(0.5, `rgba(124,58,237,${(0.18 * lum).toFixed(3)})`);
  halo.addColorStop(1, 'rgba(124,58,237,0)');
  c.fillStyle = halo;
  c.beginPath(); c.arc(cx, cy, rc * 2.3, 0, 2 * Math.PI); c.fill();
  const disque = c.createRadialGradient(cx - rc * 0.3, cy - rc * 0.35, rc * 0.1, cx, cy, rc);
  disque.addColorStop(0, `rgba(224,251,255,${(0.55 + 0.45 * lum).toFixed(3)})`);
  disque.addColorStop(0.45, `rgba(34,211,238,${(0.45 + 0.5 * lum).toFixed(3)})`);
  disque.addColorStop(1, `rgba(124,58,237,${(0.5 + 0.45 * lum).toFixed(3)})`);
  c.fillStyle = disque;
  c.beginPath(); c.arc(cx, cy, rc, 0, 2 * Math.PI); c.fill();
}

function dessinerSpectro() {
  const s = anim.spectro;
  if (!app.colonnes.length) return;
  const c = s.ctx, W = s.W, H = s.H;
  const largeur = Math.max(1, Math.round(2 * anim.dpr));
  if (!s.image || s.image.height !== H || s.image.width !== largeur) s.image = c.createImageData(largeur, H);
  const img = s.image, d = img.data, lut = anim.lut;
  while (app.colonnes.length) {
    const col = app.colonnes.shift();
    c.drawImage(el.spectro, -largeur, 0);   // décale l'historique vers la gauche
    const nb = col.length;
    for (let y = 0; y < H; y++) {
      const idx = Math.round((1 - y / (H - 1)) * (nb - 1));   // haut = +fmax (approche)
      const db = col[idx];
      const u = Math.max(0, Math.min(255, Math.round((db + 3) / 33 * 255)));
      const p = u * 3;
      for (let x = 0; x < largeur; x++) {
        const o = (y * largeur + x) * 4;
        d[o] = lut[p]; d[o + 1] = lut[p + 1]; d[o + 2] = lut[p + 2]; d[o + 3] = 255;
      }
    }
    c.putImageData(img, W - largeur, 0);
  }
}

function majTextes() {
  const pct = Math.round(app.niveauAffiche * 100);
  if (pct !== anim.pctAffiche) {
    anim.pctAffiche = pct;
    el.niveauPct.textContent = pct;
    el.jaugeVal.textContent = `${pct} %`;
  }
  const j = Math.round(app.niveauAffiche * 1000) / 1000;
  if (j !== anim.jaugeAffichee) {
    anim.jaugeAffichee = j;
    el.jaugeRempli.style.transform = `scaleX(${j})`;
  }
  const va = Math.abs(app.vAffiche) < 0.005 ? 0 : app.vAffiche;
  const vt = (va > 0 ? '+' : va < 0 ? '−' : '') + fmt(Math.abs(va));
  if (vt !== anim.vTexte) { anim.vTexte = vt; el.vitesse.textContent = vt; }
  if (app.direction !== anim.dirAffichee) {
    anim.dirAffichee = app.direction;
    el.carteDirection.dataset.dir = app.direction;
    el.direction.textContent = { approche: 'APPROCHE', eloignement: 'ÉLOIGNEMENT', immobile: 'IMMOBILE' }[app.direction];
  }
  const vv = app.mode === 'simulation' && app.vVrai !== null ? `vraie : ${app.vVrai >= 0 ? '+' : '−'}${fmt(Math.abs(app.vVrai))} m/s` : '';
  if (vv !== anim.vVraieTexte) { anim.vVraieTexte = vv; el.vitesseVraie.textContent = vv; }
}

// ------------------------------------------------------------------ Initialisation
function initialiser() {
  afficherReglages();
  brancherReglages();
  majBoutons();
  majDiagnostic();

  el.btnDemarrer.addEventListener('click', () => (app.mode === 'micro' ? arreter() : demarrer(false)));
  el.btnSim.addEventListener('click', () => (app.mode === 'simulation' ? arreter() : demarrer(true)));
  el.btnReglages.addEventListener('click', () => ouvrirReglages(!el.reglages.classList.contains('ouvert')));
  el.btnFermer.addEventListener('click', () => ouvrirReglages(false));
  el.voile.addEventListener('click', () => ouvrirReglages(false));
  el.btnRecalibrer.addEventListener('click', recalibrer);
  el.btnTest.addEventListener('click', lancerTest);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') ouvrirReglages(false); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && app.mode !== 'arret') demanderEcranAllume();
  });

  if (!window.isSecureContext) {
    afficherMessage('avertissement', 'Micro indisponible sur cette adresse.',
      ' Le micro exige HTTPS ou localhost. Le mode « Simulation » reste utilisable.', [], 'contexte');
  }

  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(redimensionner).observe(el.radar);
    new ResizeObserver(redimensionner).observe(el.spectro);
  }
  window.addEventListener('resize', redimensionner);
  redimensionner();
  requestAnimationFrame(boucle);

  if (new URLSearchParams(location.search).has('test')) {
    ouvrirReglages(true);
    lancerTest();
  }
}

initialiser();
