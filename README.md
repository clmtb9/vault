# Vault (frontend)

PWA de coffre-fort chiffré, JavaScript vanilla (modules ES), publiée sur GitHub Pages.

## Codes 2FA (modale, copie, validité, historique)

- Bouton « Copier le code » (et toucher le code) : copie sans espaces via `copyToClipboard` (même module que les fiches, `clipboard.js`), retour « Copié ✓ — effacement dans 30 s » (`aria-live="polite"`). Effacement après le plus court de : délai réglé et expiration du code ; n'efface pas un contenu étranger. Repli : texte sélectionnable puis `execCommand('copy')`. Option « Fermer après la copie ». Aucune notification de copie ne contient le code.
- Compte à rebours (`otp.js`) : barre + `mm:ss`, alerte sous 30 s (texte + motif, pas la couleur seule), « Code probablement expiré » à zéro (copie toujours possible). Sans durée détectée : « Reçu il y a X min ». Voir `backend/OTP-SETUP.md` pour la détection côté Scaleway.
- Historique « Codes récents » : en mémoire uniquement, 10 entrées / 10 min par défaut (5/10/30 min ou désactivé), doublons < 60 s ignorés, codes masqués (re-masquage automatique), purge au verrouillage, à la fermeture et via « Tout effacer ». Seuls les codes reçus application ouverte sont captés.

## Lien pour lier un autre appareil

- Réglages → Sécurité → « Lien pour lier un appareil… » (ré-authentification requise). L’application génère un lien `…/index.html#join=…`, son QR code, et un **code à usage unique** `XXXXX-XXXXX` (10 caractères, ≈ 49 bits) à transmettre **par un autre canal** que le lien.
- La Clé Maître est chiffrée en AES-GCM avec une clé dérivée du code (PBKDF2, 600 000 itérations) dans `join-link.js`. Elle n’apparaît jamais en clair dans le lien, qui vit dans le fragment d’URL (jamais envoyé au serveur ni en `Referer`) ; l’expiration (15 min) est authentifiée dans le chiffrement.
- Sur le nouvel appareil, l’ouverture du lien affiche « Ajouter un appareil » avec un champ de code ; le fragment est retiré de l’URL et la charge utile reste en mémoire. Une fois le code validé, la Clé Maître préremplit (champ masqué) les onglets PC et Mobile ; il reste à choisir le PIN / créer la clé biométrique.
- Le lien et le code sont effacés à la fermeture de la fenêtre, à l’expiration et au verrouillage ; la copie du lien suit l’effacement automatique du presse-papiers.
- Limites : le lien n’est pas révocable avant son expiration (l’expiration est appliquée côté client) ; il **ne donne aucun accès au serveur** — le nouvel appareil doit toujours être autorisé (`ALLOWED_USERS_JSON` pour un PC, enregistrement de la passkey pour un mobile).

## Aperçu pendant l'import

- Envoi en cours : bouton « 👁 Voir le document » sur le voile de progression (le voile est alors masqué) et « 👁 » sur chaque ligne du panneau d'envois. Le fichier local est lu directement, sans passer par le coffre ; l'envoi continue en arrière-plan.
- Classement d'un nouveau document (ou d'un lot) : bouton « 👁 Voir » par document, qui déchiffre et ouvre la visionneuse par-dessus la fenêtre de classement.
- L'URL en clair créée pour l'aperçu est révoquée à la fermeture de la visionneuse (et au verrouillage). L'aperçu local n'offre pas « 📤 Pages » (le document n'est pas encore dans le coffre).

## Partage de pages d'un PDF

- Dans la visionneuse PDF : « 📤 Pages » ouvre « Partager des pages » : cases sur miniatures (rendues à la demande), saisie `1-3, 5, 8`, « Page courante », « Tout sélectionner ». Les pages sont toujours livrées dans l'ordre du document.
- Génération avec **pdf-lib** hébergé localement (`vendor/pdf-lib.esm.min.js`) dans un **Web Worker** module (`pdf-worker.js`, logique dans `pdf-core.js`) : `copyPages` puis `save`, sans aucune métadonnée (titre, auteur, producteur, dates). Nom : `NomOriginal_p3-5.pdf` (non contigu : `_p1-3+5+8`).
- Deux gestes pour conserver l'activation utilisateur : « Préparer » (affiche la taille réelle) puis « Partager » (`navigator.share({ files })`, repli en téléchargement si `canShare` échoue). Toute modification de la sélection ou des options invalide la préparation.
- Options : filigrane « Copie pour X, date » ; « aplatir en images » (rendu PDF.js → JPEG → PDF : le texte d'origine disparaît réellement, aucun simple rectangle noir) ; « Enregistrer aussi dans le coffre » (la copie est liée à l'original, voir Liens).
- Rappel au premier usage : le fichier partagé sort du chiffrement du coffre. Mémoire insuffisante : message clair (`explainPdfError`).
- PDF.js (`vendor/pdfjs/`, v4.4.168) et SimpleWebAuthn (`vendor/simplewebauthn-browser.mjs`, v10.0.0) sont hébergés localement ; seul Tesseract.js reste chargé depuis `esm.sh`.
- Limites : filigrane limité au Latin-1 ; le texte d'un PDF protégé par mot de passe n'est pas géré ; l'aplatissement rend ~1,8× et peut être lent sur de gros PDF.

## Liens entre éléments

- Index chiffré : `vaultData.links = [{ id, a, b, kind, createdAt }]` (`kind` : `relatedTo` | `proofFor` | `credentialsFor`), table d’arêtes unique sans duplication par élément. Liens non orientés (A-B = B-A), au plus un par paire. Absence de `links` = tableau vide ; `Map<id, arêtes[]>` construite au chargement (`links.js`).
- Section « Éléments liés » dans les fiches et les documents : pastilles icône + nom (jamais de champ secret), « Lier à… » (recherche de l’application, filtre par type), navigation avec pile « ← Retour ».
- À l’import, une suggestion de lien (institution détectée par OCR) est proposée et doit être validée manuellement.
- Suppression d’un élément lié : avertissement (« lié à N éléments ») puis suppression des arêtes ; réglages → Stockage : retrait des liens orphelins.
- Écritures concurrentes : à l’ajout d’un lien, fusion par union d’`id` avec la version distante. Limite : sans tombstone, un lien supprimé sur un appareil peut réapparaître s’il est encore présent localement sur un autre au moment d’une fusion.

## Réglages

Écran unique « ⚙️ Réglages » (`settings-view.js`). Deux portées, signalées par un badge :
- **📱 Cet appareil** : `localStorage` clé `vault_settings_v1` (verrouillage, flou, re-masquage, effacement du presse-papiers, historique 2FA, Wi-Fi seulement…). Schéma versionné (`settings.js`), champ absent = valeur par défaut sûre, champs inconnus conservés.
- **☁ Partagé** : `vaultData.settings` dans l’index chiffré (rappels 30/7/1 j, indexation automatique des nouveaux documents). Les paliers actifs sont recopiés dans le planning lu par le Service Worker.
- Toute **baisse de sécurité** (délai plus long, flou désactivé, effacement plus tardif, historique plus long) exige `verifySensitiveAction()` (biométrie / PIN).
- Sections : Sécurité (PIN, appareils, sauvegarde de la clé maître), Notifications (statut, abonnement, test de bout en bout `push-test`), Indexation/OCR (indexés, partiels « 5/42 pages », Continuer / Reconstruire, Wi-Fi seulement), Stockage (calculé depuis l’index + `navigator.storage.estimate()`), Synchronisation, À propos (commit via `version.json`, mise à jour disponible, export de l’index **sans secrets**).
- Limites : le test « Wi-Fi seulement » repose sur `navigator.connection.type` (Android Chrome) ; s’il est indisponible l’indexation reste autorisée. Le test de notifications complet nécessite le backend mis à jour (`push-test`) ; sinon un test local est affiché.

## Appareils (niveau A)

- Sur le nouvel appareil (« Initialiser ou ajouter un appareil » → PC) : clé maître (jamais affichée ni journalisée, champ vidé), nom d’appareil, PIN local. Une paire ECDSA P-256 est générée (WebCrypto), la clé privée est chiffrée par le PIN (PBKDF2).
- L’entrée affichée est exactement `{"id","publicKey","counter"}` (format de `ALLOWED_USERS_JSON` lu par `handler.js`), avec validation de forme, bouton Copier, QR code (bibliothèque locale `vendor/qrcode.mjs`) et empreinte courte `XXXX-XXXX` (SHA-256 de l’identifiant de l’appareil). Guide en 3 étapes et bouton « Tester la connexion » (`ok` / `appareil inconnu`).
- Registre `vaultData.devices` (nom, empreinte, dernier accès) mis à jour à chaque déverrouillage ; « Révoquer » supprime `keys/<credentialId>.enc` (mobiles), retire l’appareil du registre et affiche l’entrée à retirer de `ALLOWED_USERS_JSON` (le serveur ne peut pas modifier sa propre configuration). L’appareil courant ne peut pas être révoqué.
- Niveau B (approbation depuis un appareil existant) : hors périmètre.

## Verrouillage automatique

- Délai réglable (⏱ « Verrouillage automatique ») : 30 s, 1 min, **2 min (défaut)**, 5 min, 15 min, « dès l’arrière-plan ». Pas d’option « Jamais » ; en mode « arrière-plan », une limite de 15 min s’applique aussi en avant-plan.
- Réglage **par appareil** : `localStorage`, clé `vault_settings_v1` (`{ version, autoLockMs, blurOnFocusLoss }`, champs absents = valeurs par défaut).
- Logique dans `auto-lock.js` (horloge injectée, testée avec Vitest) ; branchement dans `app.js` (`lockNow`).
- Au retour d’arrière-plan, la comparaison d’horloge est faite avant tout réaffichage. Verrouillage aussi si l’horloge recule de plus de 2 s.
- Exceptions : lecture audio/vidéo, modale 2FA ouverte, prompts système (sélecteur de fichiers, partage, téléchargement : drapeau `suspend`, 2 min max).
- Envoi en cours : l’écran de verrouillage est affiché et le contenu retiré du DOM, mais la clé n’est effacée qu’une fois la file d’envois terminée, **au plus 60 s** après le verrouillage. Passé ce délai (par exemple hors ligne), les envois sont interrompus (progression conservée, reprise possible) et la clé est effacée.
- Les lectures et écritures de l’index sont sérialisées ; un rechargement (« Synchroniser », ajout de fichiers) est ignoré tant qu’un envoi, une indexation ou une écriture est en cours, pour ne jamais perdre une entrée en cours d’enregistrement.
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
- Tesseract.js est encore chargé depuis `esm.sh` (incompatible avec une CSP stricte) : à traiter séparément.

## Tests

```
npm install
npm test            # Vitest (logique)
npx playwright install chromium
npm run test:e2e    # Playwright (vault-core.js remplacé par un module factice)
```
