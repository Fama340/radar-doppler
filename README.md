# Radar Doppler acoustique

Application web (HTML/CSS/JavaScript pur, sans dépendance) qui émet une porteuse inaudible à 19 kHz, capte l'écho au micro et mesure le décalage Doppler d'un mouvement de main. Un son audible monte quand la main s'approche et diminue progressivement quand elle s'éloigne.

## Lancer sur ordinateur

Le micro n'est autorisé qu'en **HTTPS** ou sur **localhost** : ouvrir `index.html` par double-clic ne marche pas. Dans le dossier du projet :

```
python -m http.server 8000
```

Puis ouvrez <http://localhost:8000>.

- **Démarrer** : émet la porteuse, ouvre le micro, calibre pendant 3 s (ne bougez pas), puis détecte.
- **Simulation** : même traitement sur un signal simulé (équivalent de `simuler()` de `radar_core.py`), sans micro ni haut-parleur.
- **Réglages > Test automatique** : passe 11 s de signal simulé dans la chaîne et compare la vitesse retrouvée à la vraie. On peut aussi ouvrir directement <http://localhost:8000/?test>.

Volume conseillé : 30 à 60 %. Si la marge de la porteuse est inférieure à 15 dB, l'appli affiche un avertissement.

## Tester sur téléphone

Le téléphone doit charger la page en HTTPS : une adresse `http://192.168.x.x:8000` du réseau local **ne donne pas accès au micro**. Solutions possibles :

1. **Hébergement statique HTTPS** (le plus simple) : déposez les fichiers sur GitHub Pages, Netlify Drop ou équivalent, puis ouvrez l'adresse `https://…` sur le téléphone.
2. **Tunnel HTTPS** vers le serveur local, par exemple `npx localtunnel --port 8000` ou `cloudflared tunnel --url http://localhost:8000`.
3. **Android + Chrome par câble USB** : activez le débogage USB, ouvrez `chrome://inspect` sur le PC, puis *Port forwarding* 8000 → `localhost:8000`. Le téléphone ouvre alors `http://localhost:8000`, qui est considéré comme sécurisé.

Beaucoup de haut-parleurs de téléphone restituent mal 19 kHz : si la porteuse n'est pas captée, essayez 17 ou 18 kHz dans les réglages.

## Fichiers

| Fichier | Rôle |
|---|---|
| `index.html`, `style.css` | Interface |
| `app.js` | Audio (porteuse, son de retour), micro, affichage, gestion des erreurs |
| `radar-worklet.js` | Traitement du signal (AudioWorklet), simulation, niveau de proximité, test automatique |
| `tableau-de-bord.html`, `.css`, `.js` | Tableau de bord du projet : figures des étapes 0 à 5, chiffres clés, tableaux (lien en haut de l'appli) |
| `figures/` | Figures produites par les scripts Python |
| `radar_core.py` et scripts `etape*.py` | Traitement de référence en Python (non publiés dans ce dépôt) |
