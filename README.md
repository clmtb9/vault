# Vault (frontend)

PWA de coffre-fort chiffré, JavaScript vanilla (modules ES), publiée sur GitHub Pages.

## Codes 2FA (modale, copie, validité, historique)

- Bouton « Copier le code » (et toucher le code) : copie sans espaces via `copyToClipboard` (même module que les fiches, `clipboard.js`), retour « Copié ✓ — effacement dans 30 s » (`aria-live="polite"`). Effacement après le plus court de : délai réglé et expiration du code ; n'efface pas un contenu étranger. Repli : texte sélectionnable puis `execCommand('copy')`. Option « Fermer après la copie ». Aucune notification de copie ne contient le code.
- Compte à rebours (`otp.js`) : barre + `mm:ss`, alerte sous 30 s (texte + motif, pas la couleur seule), « Code probablement expiré » à zéro (copie toujours possible). Sans durée détectée : « Reçu il y a X min ». Voir `backend/OTP-SETUP.md` pour la détection côté Scaleway.
- Historique « Codes récents » : en mémoire uniquement, 10 entrées / 10 min par défaut (5/10/30 min ou désactivé), doublons < 60 s ignorés, codes masqués (re-masquage automatique), purge au verrouillage, à la fermeture et via « Tout effacer ». Seuls les codes reçus application ouverte sont captés.

## Verrouillage automatique

- Délai réglable (⏱ « Verrouillage automatique ») : 30 s, 1 min, **2 min (défaut)**, 5 min, 15 min, « dès l’arrière-plan ». Pas d’option « Jamais » ; en mode « arrière-plan », une limite de 15 min s’applique aussi en avant-plan.
- Réglage **par appareil** : `localStorage`, clé `vault_settings_v1` (`{ version, autoLockMs, blurOnFocusLoss }`, champs absents = valeurs par défaut).
- Logique dans `auto-lock.js` (horloge injectée, testée avec Vitest) ; branchement dans `app.js` (`lockNow`).
- Au retour d’arrière-plan, la comparaison d’horloge est faite avant tout réaffichage. Verrouillage aussi si l’horloge recule de plus de 2 s.
- Exceptions : lecture audio/vidéo, modale 2FA ouverte, prompts système (sélecteur de fichiers, partage, téléchargement : drapeau `suspend`, 2 min max).
- Envoi en cours : l’écran de verrouillage est affiché et le contenu retiré du DOM, mais la clé n’est effacée qu’une fois la file d’envois terminée.
- Purge : clé maître, index, caches de recherche, visionneuses/modales fermées, PDF.js détruit, `revokeObjectURL` sur tous les blobs, canvas vidés, champs vidés, contenu sensible retiré du DOM, presse-papiers vidé (meilleur effort).
- `BroadcastChannel('vault-lock')` verrouille tous les onglets.
- Recouvrement opaque synchrone sur `visibilitychange`→hidden et `pagehide`. Option séparée (désactivée par défaut) : flou à la perte de focus sur PC.

### Limites connues

- Meilleur effort : une PWA ne peut pas empêcher la capture d’écran de la liste des applications récentes.
- Le presse-papiers ne peut être vidé que si la page a le focus (sinon tentative au prochain focus).
- Un envoi en cours garde la clé en mémoire jusqu’à sa fin.
- Un retour d’arrière-plan avant le délai compte comme une activité.
- Les noms de fichiers d’envois interrompus restent dans `localStorage` (`vault_upload_state_v1`) ; non traité ici.
- Baisse du niveau de sécurité (délai plus long) sans ré-authentification : prévu avec l’écran de réglages.
- PDF.js, Tesseract et SimpleWebAuthn sont encore chargés depuis `esm.sh` (incompatible avec une CSP stricte) : à traiter séparément.

## Tests

```
npm install
npm test            # Vitest (logique)
npx playwright install chromium
npm run test:e2e    # Playwright (vault-core.js remplacé par un module factice)
```
