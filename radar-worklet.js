'use strict';
/*
 * radar-worklet.js : traitement du signal du radar Doppler acoustique.
 *
 * Ce fichier est chargé à deux endroits :
 *   - dans l'AudioWorklet (audioWorklet.addModule) pour le traitement temps réel ;
 *   - dans la page (<script>) pour le test automatique de la chaîne sur signal simulé.
 * Il n'a aucune dépendance et n'utilise ni import ni export.
 *
 * Référence : radar_core.py (analyser_signal, estimer_porteuse, simuler).
 * Écarts assumés par rapport au Python (passage au temps réel) :
 *   - filtres causaux (cascade de biquads) au lieu de sosfiltfilt (aller-retour) ;
 *   - porteuse estimée pendant la calibration (Welch 8192 points au lieu de 16384,
 *     pour tenir dans le budget d'un bloc audio), puis suivie lentement ;
 *   - filtre médian de 3 causal (ajoute un pas de retard) ;
 *   - interpolation parabolique du pic (étape 3 E) pour une vitesse plus fine.
 */

const RADAR = Object.freeze({
  C: 343.0,                // vitesse du son (m/s)
  F0_NOMINALE: 19000,      // fréquence émise (Hz)
  DEMI_BANDE: 2000,        // passe-bande [f0 - 2000, f0 + 2000] Hz
  F_PASSE_BAS: 300,        // passe-bas après démodulation (Hz)
  F_PASSE_HAUT: 12,        // suppression du statique (Hz)
  FSD_CIBLE: 1000,         // fréquence après décimation (~1 kHz)
  NPERSEG: 256,            // fenêtre de la STFT (~256 ms)
  RECOUVREMENT: 0.875,     // pas de 32 échantillons (~32 ms)
  FMIN: 20,                // décalage minimal cherché (Hz)
  FMAX: 250,               // décalage maximal cherché (Hz), ~2,2 m/s
  SEUIL: 30,               // rapport pic / médiane minimal
  DUREE_MIN: 0.12,         // durée minimale d'un geste (s)
  // Calibration
  DUREE_CALIB: 3.0,        // durée totale (s)
  IGNORER_DEBUT: 0.2,      // s ignorées au départ (rampe, démarrage du micro)
  NPERSEG_PORTEUSE: 8192,  // Welch pour la porteuse
  NB_SEGMENTS_PORTEUSE: 7, // 7 segments recouvrants à 50 % (~0,7 s à 48 kHz)
  STABILISATION: 0.7,      // s laissées aux filtres avant de mesurer la référence
  MARGE_OK: 15,            // dB : en dessous, avertissement
  MARGE_MIN: 6,            // dB : en dessous, porteuse considérée comme non captée
  SUIVI_GAIN: 0.05,        // gain du suivi lent de la dérive de porteuse
  SUIVI_MAX: 50,           // dérive maximale suivie (Hz)
});

// ------------------------------------------------------------------ Filtres
// Biquad RBJ (transformation bilinéaire avec prédistorsion à fc) : deux sections
// avec les Q de Butterworth donnent exactement butter(4, fc) de SciPy.
function biquad(type, fc, q, fs) {
  const w0 = 2 * Math.PI * fc / fs;
  const cw = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  let b0, b1;
  if (type === 'passe-bas') { b0 = (1 - cw) / 2; b1 = 1 - cw; }
  else { b0 = (1 + cw) / 2; b1 = -(1 + cw); }
  return { b0: b0 / a0, b1: b1 / a0, b2: b0 / a0, a1: -2 * cw / a0, a2: (1 - alpha) / a0 };
}

const Q_BUTTER4 = [1 / (2 * Math.cos(Math.PI / 8)), 1 / (2 * Math.cos(3 * Math.PI / 8))];

/** Butterworth d'ordre 4 (2 biquads), équivalent de signal.butter(4, fc, type, fs). */
function butter4(type, fc, fs) {
  return Q_BUTTER4.map(q => biquad(type, fc, q, fs));
}

/** Cascade de biquads, forme directe II transposée, traitement échantillon par échantillon. */
class Cascade {
  constructor(sections) {
    this.s = sections.map(c => Object.assign({ z1: 0, z2: 0 }, c));
  }
  traiter(x) {
    const s = this.s;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      const y = c.b0 * x + c.z1;
      c.z1 = c.b1 * x - c.a1 * y + c.z2;
      c.z2 = c.b2 * x - c.a2 * y;
      x = y;
    }
    return x;
  }
}

// ------------------------------------------------------------------ FFT
/** FFT complexe radix-2 en place (sens direct, exp(-2jπkn/N)). */
class FFT {
  constructor(n) {
    if (n & (n - 1)) throw new Error('FFT : la taille doit être une puissance de 2');
    this.n = n;
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let k = 0; k < n / 2; k++) {
      this.cos[k] = Math.cos(2 * Math.PI * k / n);
      this.sin[k] = Math.sin(2 * Math.PI * k / n);
    }
    this.inv = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.inv[i] = r;
    }
  }
  transformer(re, im) {
    const n = this.n, inv = this.inv, cs = this.cos, sn = this.sin;
    for (let i = 0; i < n; i++) {
      const j = inv[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let taille = 2; taille <= n; taille <<= 1) {
      const demi = taille >> 1, pas = n / taille;
      for (let i = 0; i < n; i += taille) {
        for (let j = 0, k = 0; j < demi; j++, k += pas) {
          const a = i + j, b = a + demi;
          const c = cs[k], s = sn[k];
          const tr = re[b] * c + im[b] * s;
          const ti = im[b] * c - re[b] * s;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
  }
}

/** Fenêtre de Hanning périodique (comme signal.get_window('hann', N)). */
function hann(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n);
  return w;
}

/** Médiane des n premières valeurs (trie le tableau en place), comme np.median. */
function mediane(tab, n) {
  if (n <= 0) return 0;
  const v = tab.subarray(0, n).sort();
  const m = n >> 1;
  return n % 2 ? v[m] : 0.5 * (v[m - 1] + v[m]);
}

function mediane3(a, b, c) {
  return Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
}

// ------------------------------------------------------------------ Chaîne de traitement
/**
 * Chaîne temps réel de radar_core.analyser_signal.
 * On lui donne des blocs d'échantillons ; elle range ses résultats dans this.sorties :
 *   {type:'porteuse', f0, marge, captee}   fin de l'estimation de la porteuse
 *   {type:'calibre', f0, marge, eRef}       fin de la calibration (3 s)
 *   {type:'trame', t, calib, v, pic, rapport, eDb, geste, colonne, ecartPorteuse, porteuseDb}
 */
class RadarDSP {
  constructor(fs, config = {}) {
    this.fs = fs;
    this.D = Math.max(1, Math.floor(fs / RADAR.FSD_CIBLE));
    this.fsd = fs / this.D;
    this.N = RADAR.NPERSEG;
    this.pas = Math.round(this.N * (1 - RADAR.RECOUVREMENT));
    this.df = this.fsd / this.N;
    this.fft = new FFT(this.N);
    this.fenetre = hann(this.N);
    this.re = new Float64Array(this.N);
    this.im = new Float64Array(this.N);
    this.P = new Float64Array(this.N);
    this.anneauI = new Float64Array(this.N);
    this.anneauQ = new Float64Array(this.N);
    this.valeursZone = new Float64Array(this.N);

    this.Np = RADAR.NPERSEG_PORTEUSE;
    this.fftP = new FFT(this.Np);
    this.fenP = hann(this.Np);
    this.reP = new Float64Array(this.Np);
    this.imP = new Float64Array(this.Np);
    this.bufP = new Float64Array(this.Np / 2 * (RADAR.NB_SEGMENTS_PORTEUSE + 1));
    this.psd = new Float64Array(this.Np / 2 + 1);

    this.config = {
      f0Nominale: RADAR.F0_NOMINALE, fmin: RADAR.FMIN, fmax: RADAR.FMAX,
      seuil: RADAR.SEUIL, dureeMin: RADAR.DUREE_MIN,
    };
    this.sorties = [];
    this.nTotal = 0;
    this.configurer(config, false);
    this.recalibrer();
  }

  /** Retard entre le signal et la vitesse publiée : demi-fenêtre + un pas (médiane). */
  get retard() { return (this.N / 2 + this.pas) / this.fsd; }

  configurer(c, recalibrerSiBesoin = true) {
    const ancienne = this.config.f0Nominale;
    Object.assign(this.config, c);
    const kLim = this.N / 2 - 1;
    this.kMin = Math.max(1, Math.floor(this.config.fmin / this.df) + 1);
    this.kMax = Math.min(kLim, Math.ceil(this.config.fmax / this.df) - 1);
    this.kAff = Math.min(kLim, Math.ceil(this.config.fmax / this.df));
    if (recalibrerSiBesoin && this.config.f0Nominale !== ancienne) this.recalibrer();
  }

  recalibrer() {
    this.etat = 'porteuse';
    this.nCalib = 0;
    this.nP = 0;
    this.segP = 0;
    this.psd.fill(0);
    this.f0 = this.config.f0Nominale;
    this.f0Calib = this.f0;
    this.marge = null;
    this.eRef = 0;
    this.ampRef = 0;
  }

  traiterBloc(x) {
    for (let i = 0; i < x.length; i++) {
      this.nTotal++;
      this.nCalib++;
      if (this.etat === 'porteuse') this.collecterPorteuse(x[i]);
      else this.traiterEchantillon(x[i]);
    }
  }

  // ---- 1) Estimation de la porteuse réelle (radar_core.estimer_porteuse)
  collecterPorteuse(s) {
    if (this.nCalib <= RADAR.IGNORER_DEBUT * this.fs) return;
    this.bufP[this.nP++] = s;
    const demi = this.Np / 2;
    if (this.nP >= this.Np && (this.nP - this.Np) % demi === 0) {
      this.segmentPorteuse(this.nP - this.Np);   // un segment par bloc au plus
      if (this.segP >= RADAR.NB_SEGMENTS_PORTEUSE) this.finPorteuse();
    }
  }

  segmentPorteuse(debut) {
    const Np = this.Np, re = this.reP, im = this.imP, w = this.fenP, b = this.bufP;
    let moy = 0;
    for (let i = 0; i < Np; i++) moy += b[debut + i];
    moy /= Np;
    for (let i = 0; i < Np; i++) { re[i] = (b[debut + i] - moy) * w[i]; im[i] = 0; }
    this.fftP.transformer(re, im);
    for (let k = 0; k <= Np / 2; k++) this.psd[k] += re[k] * re[k] + im[k] * im[k];
    this.segP++;
  }

  finPorteuse() {
    const psd = this.psd, df = this.fs / this.Np, fn = this.config.f0Nominale;
    const kHaut = this.Np / 2 - 1;
    const kA = Math.max(1, Math.ceil((fn - 300) / df));
    const kB = Math.min(kHaut, Math.floor((fn + 300) / df));
    let k = kA;
    for (let j = kA; j <= kB; j++) if (psd[j] > psd[k]) k = j;
    const a = Math.log(psd[k - 1] + 1e-30), b = Math.log(psd[k] + 1e-30), c = Math.log(psd[k + 1] + 1e-30);
    const den = a - 2 * b + c;
    const fEst = (k + (den < 0 ? 0.5 * (a - c) / den : 0)) * df;

    const bruit = [];
    for (let j = 1; j <= kHaut; j++) {
      const e = Math.abs(j * df - fn);
      if (e > 600 && e < 2500) bruit.push(psd[j]);
    }
    const med = bruit.length ? mediane(Float64Array.from(bruit), bruit.length) : 0;
    let marge;
    if (psd[k] <= 0) marge = 0;
    else if (med <= 0) marge = 99;
    else marge = 10 * Math.log10(psd[k] / med);

    this.marge = marge;
    const captee = marge >= RADAR.MARGE_MIN;
    this.f0 = captee ? fEst : fn;
    this.f0Calib = this.f0;
    this.initialiserChaine();
    this.etat = 'reference';
    this.nDebutRef = this.nCalib + Math.round(RADAR.STABILISATION * this.fs);
    this.eRefSomme = 0; this.ampRefSomme = 0; this.nRef = 0;
    this.sorties.push({ type: 'porteuse', f0: this.f0, marge, captee });
  }

  initialiserChaine() {
    const fs = this.fs, f0 = this.f0;
    const fHaut = Math.min(f0 + RADAR.DEMI_BANDE, 0.98 * fs / 2);
    // Passe-bande d'ordre 4 par bord : passe-haut 4 + passe-bas 4
    // (même pente que butter(4, [f0-2000, f0+2000], 'bandpass')).
    this.passeBande = new Cascade([
      ...butter4('passe-haut', f0 - RADAR.DEMI_BANDE, fs),
      ...butter4('passe-bas', fHaut, fs),
    ]);
    this.pbI = new Cascade(butter4('passe-bas', RADAR.F_PASSE_BAS, fs));
    this.pbQ = new Cascade(butter4('passe-bas', RADAR.F_PASSE_BAS, fs));
    this.phI = new Cascade(butter4('passe-haut', RADAR.F_PASSE_HAUT, this.fsd));
    this.phQ = new Cascade(butter4('passe-haut', RADAR.F_PASSE_HAUT, this.fsd));
    this.phase = 0;
    this.w = 2 * Math.PI * f0 / fs;
    this.cptD = 0;
    this.nDec = 0;
    this.pos = 0;
    this.anneauI.fill(0);
    this.anneauQ.fill(0);
    this.iPrec = 0; this.qPrec = 0;
    this.accR = 0; this.accI = 0;
    this.amp = 0;
    this.histo = [0, 0, 0];
    this.suiteSigne = 0;
    this.suiteLong = 0;
  }

  // ---- 2) Passe-bande, démodulation I/Q, passe-bas, décimation
  traiterEchantillon(s) {
    const xb = this.passeBande.traiter(s);
    let ph = this.phase + this.w;
    if (ph >= 2 * Math.PI) ph -= 2 * Math.PI;
    this.phase = ph;
    // z = xb · exp(-jφ) = xb·cos φ - j·xb·sin φ
    const i = this.pbI.traiter(xb * Math.cos(ph));
    const q = this.pbQ.traiter(-xb * Math.sin(ph));
    if (++this.cptD >= this.D) {
      this.cptD = 0;
      this.echantillonDecime(i, q);
    }
  }

  // ---- 3) Suivi de porteuse, passe-haut 12 Hz, tampon de la STFT
  echantillonDecime(i, q) {
    // z[n]·conj(z[n-1]) : sa phase moyenne donne l'écart résiduel de la porteuse.
    const pr = i * this.iPrec + q * this.qPrec;
    const pi = q * this.iPrec - i * this.qPrec;
    this.iPrec = i; this.qPrec = q;
    const a = 0.01;
    this.accR += a * (pr - this.accR);
    this.accI += a * (pi - this.accI);
    this.amp += a * (Math.hypot(i, q) - this.amp);

    this.anneauI[this.pos] = this.phI.traiter(i);
    this.anneauQ[this.pos] = this.phQ.traiter(q);
    this.pos = (this.pos + 1) % this.N;
    this.nDec++;
    if (this.nDec >= this.N && (this.nDec - this.N) % this.pas === 0) this.trame();
  }

  // ---- 4) Une trame de STFT : pic, seuil, médiane, vitesse, énergie
  trame() {
    const N = this.N, re = this.re, im = this.im, w = this.fenetre, P = this.P;
    for (let n = 0; n < N; n++) {
      const k = (this.pos + n) % N;   // du plus ancien au plus récent
      re[n] = this.anneauI[k] * w[n];
      im[n] = this.anneauQ[k] * w[n];
    }
    this.fft.transformer(re, im);
    for (let k = 0; k < N; k++) P[k] = re[k] * re[k] + im[k] * im[k];

    // Zone fmin < |f| < fmax, des deux côtés (positif = approche)
    let m = 0, E = 0, kPic = -1, pPic = -1;
    const zone = this.valeursZone;
    for (let k = this.kMin; k <= this.kMax; k++) {
      let p = P[k];
      zone[m++] = p; E += p;
      if (p > pPic) { pPic = p; kPic = k; }
      p = P[N - k];
      zone[m++] = p; E += p;
      if (p > pPic) { pPic = p; kPic = N - k; }
    }
    const med = mediane(zone, m);
    const rapport = med > 0 ? pPic / med : 0;

    let pic = 0;
    if (rapport > this.config.seuil) {
      const a = Math.log(P[(kPic - 1 + N) % N] + 1e-30);
      const b = Math.log(P[kPic] + 1e-30);
      const c = Math.log(P[(kPic + 1) % N] + 1e-30);
      const den = a - 2 * b + c;
      const delta = den < 0 ? 0.5 * (a - c) / den : 0;
      pic = ((kPic < N / 2 ? kPic : kPic - N) + delta) * this.df;
    }
    const h = this.histo;
    h[0] = h[1]; h[1] = h[2]; h[2] = pic;
    const picF = mediane3(h[0], h[1], h[2]);
    const v = picF * RADAR.C / (2 * this.f0);   // v = Δf·c / (2 f0)

    // Colonne du spectrogramme (dB au-dessus de la médiane), de -fmax à +fmax
    const K = this.kAff;
    const colonne = new Float32Array(2 * K + 1);
    const ref = med > 0 ? med : 1e-30;
    for (let j = -K; j <= K; j++) colonne[j + K] = 10 * Math.log10((P[(j + N) % N] + 1e-30) / ref);

    // Calibration : référence d'énergie au repos
    if (this.etat === 'reference') {
      if (this.nCalib >= this.nDebutRef) {
        this.eRefSomme += E; this.ampRefSomme += this.amp; this.nRef++;
      }
      if (this.nCalib >= RADAR.DUREE_CALIB * this.fs) this.finCalibration(E);
    }

    const calib = this.etat !== 'actif';
    let eDb = 0, ecart = 0, porteuseDb = 0, geste = null;
    if (!calib) {
      eDb = 10 * Math.log10((E + 1e-30) / (this.eRef + 1e-30));
      ecart = Math.atan2(this.accI, this.accR) * this.fsd / (2 * Math.PI);
      const f0Nouv = this.f0 + RADAR.SUIVI_GAIN * ecart;
      if (Math.abs(ecart) > 0.2 && Math.abs(f0Nouv - this.f0Calib) < RADAR.SUIVI_MAX) {
        this.f0 = f0Nouv;
        this.w = 2 * Math.PI * this.f0 / this.fs;
      }
      porteuseDb = 20 * Math.log10((this.amp + 1e-12) / (this.ampRef + 1e-12));

      // Geste : suite de trames de même signe, durée >= dureeMin (formule du Python)
      if (v !== 0) {
        const sg = Math.sign(v);
        if (sg === this.suiteSigne) this.suiteLong++;
        else { this.suiteSigne = sg; this.suiteLong = 1; }
        const duree = (this.suiteLong - 1) * this.pas / this.fsd + N / this.fsd / 4;
        if (duree >= this.config.dureeMin) geste = sg > 0 ? 'APPROCHE' : 'ÉLOIGNEMENT';
      } else {
        this.suiteSigne = 0; this.suiteLong = 0;
      }
    }

    this.sorties.push({
      type: 'trame', t: this.nTotal / this.fs, calib,
      v: calib ? 0 : v, pic: picF, rapport, eDb, geste, colonne,
      ecartPorteuse: ecart, porteuseDb, f0: this.f0,
    });
  }

  finCalibration(E) {
    this.eRef = this.nRef > 0 ? this.eRefSomme / this.nRef : E;
    this.ampRef = this.nRef > 0 ? this.ampRefSomme / this.nRef : this.amp;
    this.etat = 'actif';
    this.histo = [0, 0, 0];
    this.sorties.push({ type: 'calibre', f0: this.f0, marge: this.marge, eRef: this.eRef,
                        fs: this.fs, fsd: this.fsd });
  }
}

// ------------------------------------------------------------------ Simulation
/** Générateur pseudo-aléatoire reproductible (mulberry32). */
function aleatoire(graine) {
  let a = graine >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Équivalent temps réel de radar_core.simuler() : porteuse + écho Doppler + bruit blanc.
 * Scénario de 8 s (bouclé) : approche à 0,5 m/s, puis éloignement à 0,9 m/s.
 * Le scénario ne démarre qu'à la fin de la calibration (demarrerScenario).
 */
class Simulateur {
  constructor(fs, o = {}) {
    this.fs = fs;
    this.duree = o.duree || 8;
    this.f0 = o.f0 || RADAR.F0_NOMINALE;
    this.snrDb = o.snrDb === undefined ? 15 : o.snrDb;
    this.ampPorteuse = 0.4;
    this.ampEcho = 0.03;
    this.derive = 2.0;          // dérive d'horloge simulée (Hz)
    this.lissage = 0.1;         // transitions douces (0,1 s)
    this.gestes = [[0.25, 0.375, 0.5], [0.56, 0.65, -0.9]];   // [début, fin] en fraction, v (m/s)
    this.alea = aleatoire(o.graine || 12345);
    this.n = 0;
    this.nDebut = null;
    this.phP = 0;
    this.phE = 0;
    this.gaussReserve = null;
  }
  configurer(o) {
    if (o.f0 !== undefined) this.f0 = o.f0;
    if (o.snrDb !== undefined) this.snrDb = o.snrDb;
  }
  get sigma() { return this.ampEcho / Math.SQRT2 / Math.pow(10, this.snrDb / 20); }
  get tDebut() { return this.nDebut === null ? null : this.nDebut / this.fs; }
  /** Temps écoulé dans le scénario (s), ou -1 s'il n'a pas commencé. */
  get tScenario() { return this.nDebut === null ? -1 : (this.n - this.nDebut) / this.fs; }
  demarrerScenario() { this.nDebut = this.n; }
  arreterScenario() { this.nDebut = null; }

  /** Vitesse vraie (rectangles lissés par une moyenne glissante de 0,1 s), positif = approche. */
  vitesseScenario(ts) {
    if (ts === null || ts < 0) return 0;
    const t = ts % this.duree, L = this.lissage;
    let v = 0;
    for (let g = 0; g < this.gestes.length; g++) {
      const [a, b, amp] = this.gestes[g];
      const ta = a * this.duree, tb = b * this.duree;
      const recouvrement = Math.min(t + L / 2, tb) - Math.max(t - L / 2, ta);
      if (recouvrement > 0) v += amp * recouvrement / L;
    }
    return v;
  }

  gauss() {
    if (this.gaussReserve !== null) { const g = this.gaussReserve; this.gaussReserve = null; return g; }
    let u = 0;
    while (u === 0) u = this.alea();
    const r = Math.sqrt(-2 * Math.log(u)), th = 2 * Math.PI * this.alea();
    this.gaussReserve = r * Math.sin(th);
    return r * Math.cos(th);
  }

  generer(sortie, n) {
    const fr = this.f0 + this.derive, k = 2 * Math.PI * fr / this.fs, sigma = this.sigma;
    const deuxPi = 2 * Math.PI;
    for (let i = 0; i < n; i++) {
      const v = this.nDebut === null ? 0 : this.vitesseScenario((this.n - this.nDebut) / this.fs);
      this.phP += k;
      if (this.phP >= deuxPi) this.phP -= deuxPi;
      this.phE += k * (1 + 2 * v / RADAR.C);   // phase de l'écho : f·(1 + 2v/c)
      if (this.phE >= deuxPi) this.phE -= deuxPi;
      sortie[i] = this.ampPorteuse * Math.cos(this.phP) + this.ampEcho * Math.cos(this.phE)
                + sigma * this.gauss();
      this.n++;
    }
  }
}

// ------------------------------------------------------------------ Niveau de proximité
/**
 * Niveau de proximité entre 0 et 1, mis à jour à chaque trame.
 *  - intégration de la vitesse : approche -> monte, éloignement -> descend ;
 *    chaque pas est pondéré par l'énergie de la bande Doppler (eDb, référence au repos) :
 *    une main proche renvoie plus d'énergie, son geste compte davantage ;
 *  - fuite lente vers 0 quand rien ne bouge ;
 *  - lissage : attaque rapide, relâchement lent (le son diminue progressivement).
 */
class SuiviProximite {
  constructor(o = {}) {
    this.gain = o.gain || 1.2;              // niveau gagné par mètre parcouru (sensibilité 1)
    this.sensibilite = o.sensibilite || 1;
    this.eDbPlein = o.eDbPlein || 20;        // énergie (dB) pour laquelle le poids est maximal
    this.tauFuite = o.tauFuite || 6;         // s
    this.tauAttaque = o.tauAttaque || 0.08;  // s
    this.tauRelachement = o.tauRelachement || 1.0; // s
    this.reinitialiser();
  }
  reinitialiser() { this.brut = 0; this.niveau = 0; }
  maj(v, eDb, dt) {
    const eNorm = Math.min(1, Math.max(0, eDb / this.eDbPlein));
    if (v !== 0) this.brut += this.gain * this.sensibilite * v * dt * (0.5 + eNorm);
    else this.brut *= Math.exp(-dt / this.tauFuite);
    this.brut = Math.min(1, Math.max(0, this.brut));
    const tau = this.brut > this.niveau ? this.tauAttaque : this.tauRelachement;
    this.niveau += (this.brut - this.niveau) * (1 - Math.exp(-dt / tau));
    if (this.niveau < 1e-3 && this.brut < 1e-3) this.niveau = 0;
    return this.niveau;
  }
}

// ------------------------------------------------------------------ Test automatique
/**
 * Fait passer 3 s de calibration + 8 s de scénario simulé dans la chaîne complète
 * et compare la vitesse retrouvée à la vraie, puis vérifie le niveau de proximité.
 */
function testerChaine(o = {}) {
  const fs = o.fs || 48000, f0 = o.f0 || RADAR.F0_NOMINALE;
  const snrDb = o.snrDb === undefined ? 15 : o.snrDb;
  const horloge = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const debut = horloge();
  const dsp = new RadarDSP(fs, { f0Nominale: f0 });
  const sim = new Simulateur(fs, { f0, snrDb, graine: o.graine || 2026 });
  const suivi = new SuiviProximite();
  const bloc = new Float32Array(128);
  const total = Math.ceil((RADAR.DUREE_CALIB + sim.duree + 0.5) * fs);
  const dt = dsp.pas / dsp.fsd;
  const trames = [];
  let porteuse = null, calib = null;

  for (let n = 0; n < total; n += bloc.length) {
    sim.generer(bloc, bloc.length);
    dsp.traiterBloc(bloc);
    for (const m of dsp.sorties) {
      if (m.type === 'porteuse') porteuse = m;
      else if (m.type === 'calibre') { calib = m; sim.demarrerScenario(); }
      else if (m.type === 'trame' && !m.calib && sim.tDebut !== null) {
        const ts = m.t - sim.tDebut - dsp.retard;
        trames.push({ ts, v: m.v, vVrai: sim.vitesseScenario(ts), niveau: suivi.maj(m.v, m.eDb, dt) });
      }
    }
    dsp.sorties.length = 0;
  }

  const D = sim.duree;
  const entre = (a, b) => trames.filter(t => t.ts >= a && t.ts <= b);
  const med = arr => {
    if (!arr.length) return NaN;
    const s = arr.slice().sort((x, y) => x - y), k = s.length >> 1;
    return s.length % 2 ? s[k] : 0.5 * (s[k - 1] + s[k]);
  };
  const niveauA = ts => {
    let best = null;
    for (const t of trames) if (!best || Math.abs(t.ts - ts) < Math.abs(best.ts - ts)) best = t;
    return best ? best.niveau : NaN;
  };
  const pct = x => `${Math.round(100 * x)} %`;

  const app = entre(0.25 * D + 0.15, 0.375 * D - 0.15);
  const elo = entre(0.56 * D + 0.15, 0.65 * D - 0.15);
  const repos = [...entre(0.3, 0.25 * D - 0.3), ...entre(0.375 * D + 0.4, 0.56 * D - 0.4),
                 ...entre(0.65 * D + 0.4, D - 0.3)];
  const fApp = app.filter(t => t.v > 0).length / Math.max(1, app.length);
  const vApp = med(app.filter(t => t.v > 0).map(t => t.v));
  const fElo = elo.filter(t => t.v < 0).length / Math.max(1, elo.length);
  const vElo = med(elo.filter(t => t.v < 0).map(t => t.v));
  const faux = repos.filter(t => t.v !== 0).length / Math.max(1, repos.length);
  const scen = entre(0, D);
  const rmse = Math.sqrt(scen.reduce((s, t) => s + (t.v - t.vVrai) ** 2, 0) / Math.max(1, scen.length));

  const nAvant = niveauA(0.25 * D - 0.1);
  const nFinApp = niveauA(0.375 * D + 0.2);
  const nAvantElo = niveauA(0.56 * D - 0.05);
  const nApresElo = niveauA(0.65 * D + 0.3);
  const variations = (a, b) => {
    const s = entre(a, b);
    let baisse = 0, hausse = 0;
    for (let i = 1; i < s.length; i++) {
      const d = s[i].niveau - s[i - 1].niveau;
      baisse = Math.max(baisse, -d); hausse = Math.max(hausse, d);
    }
    return { baisse, hausse };
  };
  const varApp = variations(0.25 * D, 0.375 * D + 0.1);
  const varElo = variations(0.56 * D, 0.65 * D + 1.0);
  const fVraie = f0 + sim.derive;

  const verifs = [
    { nom: 'Porteuse retrouvée', ok: !!calib && Math.abs(calib.f0 - fVraie) < 1,
      detail: calib ? `${calib.f0.toFixed(2)} Hz (vraie : ${fVraie.toFixed(2)} Hz)` : 'calibration non terminée' },
    { nom: 'Marge de la porteuse ≥ 15 dB', ok: !!porteuse && porteuse.marge >= RADAR.MARGE_OK,
      detail: porteuse ? `${porteuse.marge.toFixed(1)} dB` : '—' },
    { nom: 'Approche détectée (0,50 m/s)', ok: fApp >= 0.8 && Math.abs(vApp - 0.5) <= 0.08,
      detail: `${pct(fApp)} des trames, v médiane ${isNaN(vApp) ? '—' : '+' + vApp.toFixed(3)} m/s` },
    { nom: 'Éloignement détecté (−0,90 m/s)', ok: fElo >= 0.8 && Math.abs(vElo + 0.9) <= 0.1,
      detail: `${pct(fElo)} des trames, v médiane ${isNaN(vElo) ? '—' : vElo.toFixed(3)} m/s` },
    { nom: 'Pas de fausse détection au repos', ok: faux <= 0.05,
      detail: `${pct(faux)} de trames non nulles` },
    { nom: 'Le niveau monte à l\'approche', ok: nFinApp - nAvant >= 0.4 && varApp.baisse <= 0.01,
      detail: `${pct(nAvant)} → ${pct(nFinApp)}` },
    { nom: 'Le niveau descend à l\'éloignement', ok: nAvantElo - nApresElo >= 0.3 && varElo.hausse <= 0.01,
      detail: `${pct(nAvantElo)} → ${pct(nApresElo)}` },
    { nom: 'Descente progressive (pas de coupure)', ok: varElo.baisse <= 0.08,
      detail: `baisse max ${pct(varElo.baisse)} par trame de ${(dt * 1000).toFixed(0)} ms` },
  ];
  return {
    ok: verifs.every(v => v.ok), verifs, rmse, duree: horloge() - debut,
    trames, dureeScenario: D, fs, fsd: dsp.fsd,
  };
}

// ------------------------------------------------------------------ AudioWorklet
if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
  class RadarProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      const o = (options && options.processorOptions) || {};
      // sampleRate est une variable globale de l'AudioWorkletGlobalScope
      this.dsp = new RadarDSP(sampleRate, o.config || {});
      this.sim = o.simulation ? new Simulateur(sampleRate, Object.assign(
        { f0: this.dsp.config.f0Nominale }, o.sim || {})) : null;
      this.tampon = new Float32Array(128);
      this.actif = true;
      this.port.onmessage = e => this.message(e.data);
    }

    message(m) {
      if (m.type === 'config') {
        if (m.config) this.dsp.configurer(m.config);
        if (this.sim) {
          if (m.sim) this.sim.configurer(m.sim);
          if (m.config && m.config.f0Nominale) this.sim.configurer({ f0: m.config.f0Nominale });
          if (this.dsp.etat === 'porteuse') this.sim.arreterScenario();
        }
      } else if (m.type === 'recalibrer') {
        this.dsp.recalibrer();
        if (this.sim) this.sim.arreterScenario();
      } else if (m.type === 'stop') {
        this.actif = false;
      }
    }

    process(inputs) {
      if (!this.actif) return false;
      let x;
      if (this.sim) {
        this.sim.generer(this.tampon, this.tampon.length);
        x = this.tampon;
      } else {
        const entree = inputs[0];
        if (!entree || !entree[0]) return true;
        x = entree[0];
      }
      this.dsp.traiterBloc(x);
      const sorties = this.dsp.sorties;
      for (let i = 0; i < sorties.length; i++) {
        const m = sorties[i];
        if (this.sim) {
          if (m.type === 'calibre') this.sim.demarrerScenario();
          else if (m.type === 'trame' && this.sim.tDebut !== null) {
            m.tScenario = m.t - this.sim.tDebut - this.dsp.retard;
            m.vVrai = this.sim.vitesseScenario(m.tScenario);
          }
        }
        if (m.colonne) this.port.postMessage(m, [m.colonne.buffer]);
        else this.port.postMessage(m);
      }
      sorties.length = 0;
      return true;
    }
  }
  registerProcessor('radar-doppler', RadarProcessor);
}
