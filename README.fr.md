<p align="center"><img src="assets/icon.png" width="112" alt="Icône de PDF Star"></p>

# PDF Star

[English](README.md) · **Français** · [Pour les LLM](README_for_llms.md)

Lecteur et éditeur PDF léger pour macOS, pensé pour remplacer Adobe Acrobat au quotidien — et **conçu pour les LLM** : n'importe quel assistant IA qui parle [MCP](https://modelcontextprotocol.io) (Claude, Cursor, un modèle local dans LM Studio…) voit ce que tu lis (page, sélection), surligne, annote, caviarde, réorganise et remplit tes PDF directement dans la fenêtre ouverte, sous tes yeux.

**Ce qui le rend « LLM-friendly » :**
- **36 outils MCP** couvrent la lecture, l'annotation, le caviardage, les pages, les formulaires et l'OCR, et chaque modification apparaît en direct dans ta fenêtre : toi et le modèle travaillez sur la même page.
- **Le modèle voit la page** : `render_page` renvoie une image, zoomable sur une zone, dont les coordonnées se reportent directement dans les arguments des outils.
- **On peut déléguer sans crainte** : rien n'est écrit sur le disque et chaque modification du modèle s'annule tant que tu n'as pas enregistré, et les appels simultanés passent en file au lieu de se télescoper.
- **Une doc écrite pour les modèles** : [README_for_llms.md](README_for_llms.md) donne à un agent chaque paramètre, valeur renvoyée, limite et piège, avec des recettes — et une carte du code pour les agents qui veulent le modifier.

## Ce que fait l'appli

- **Lecture** : vignettes, table des matières, recherche (Cmd+F), zoom, plein écran, impression — via le viewer de [pdf.js](https://github.com/mozilla/pdf.js) (le moteur PDF de Firefox), embarqué dans `vendor/pdfjs`.
- **Navigation** : le menu *Aller* ramène là où on était après avoir suivi un lien, une entrée de la table des matières ou une vignette (*Retour* ⌘[, *Avancer* ⌘]), et propose page précédente/suivante/première/dernière et *Aller à la page…* (⌥⌘G). Le retour survit aux éditions, mais il est vidé quand on supprime, déplace ou insère des pages.
- **Sélectionner et copier du texte** : glisser pour sélectionner, Cmd+C pour copier, ou clic droit sur la sélection pour *Copier*, *Rechercher* (dictionnaire), *Surligner la sélection* (⌃⌘H) et *Caviarder la sélection*. Une page scannée n'a pas de texte à sélectionner tant qu'on n'a pas lancé l'OCR (plus bas).
- **Défilement horizontal** : bouton dans la barre d'outils ou ⇧⌘H ; le choix est mémorisé d'un lancement à l'autre.
- **Annotation à la main** : surlignage, texte libre, dessin, images, commentaires, avec annuler/rétablir (outils natifs de pdf.js, en haut à droite).
- **Signature** : l'éditeur de signature de pdf.js (dessinée, tapée ou importée), activé par défaut ici.
- **Pages** : réorganiser, supprimer, extraire depuis le panneau des vignettes ; *Fichier › Extraire des pages…* et *Fichier › Fusionner des PDF…*.
- **Formulaires** : remplissage direct dans la page, y compris les formulaires XFA d'Adobe (formulaires administratifs, comme ceux d'IRCC au Canada). Le remplissage est enregistré en mise à jour incrémentale : les droits d'utilisation Adobe du formulaire survivent, et ses propres boutons (*Valider*, codes-barres) marchent encore quand on l'ouvre dans Adobe Reader.
- **Caviardage** : *Édition › Caviarder la sélection* retire vraiment le texte sélectionné du fichier (pas un cache posé dessus) ; voir plus bas.
- **OCR** : *Fichier › Reconnaître le texte (OCR)* ajoute une couche de texte invisible et cherchable aux pages scannées (tesseract.js, anglais + français ; les données de langue sont téléchargées au premier usage puis mises en cache).
- **Enregistrer** : Cmd+S écrit le fichier d'origine, Cmd+Shift+S « Enregistrer sous ». La fermeture d'une fenêtre modifiée demande confirmation.

**Langues** : l'interface est en anglais par défaut, et aussi en français : *View › Language › Français* (le choix est mémorisé). Les noms de menus ci-dessus sont ceux de l'interface française.

## Installation

Prérequis : macOS et Node.js 22.12 ou plus récent. (L'appli est une application Electron ; elle n'a été testée que sur macOS.)

```sh
npm install
npm start                # lance l'appli en mode développement
npm run dist             # construit dist/mac-arm64/PDF Star.app (non signée)
```

Pour en faire l'appli PDF par défaut : copie `PDF Star.app` dans `/Applications`, puis dans le Finder, *Lire les informations* sur un PDF › *Ouvrir avec* › PDF Star › *Tout modifier…*.

L'appli n'étant pas signée, macOS bloque la première ouverture : clic droit › *Ouvrir*, ou `xattr -dr com.apple.quarantine "/Applications/PDF Star.app"`.

## Le serveur MCP

PDF Star fournit un serveur MCP standard (transport stdio) : il marche avec n'importe quel client MCP. La plupart prennent une entrée JSON comme celle-ci (Claude Desktop, Cursor, Windsurf, LM Studio…) :

```json
{
  "mcpServers": {
    "pdf-star": { "command": "node", "args": ["/chemin/vers/pdf_star/mcp/server.mjs"] }
  }
}
```

Avec Claude Code, une commande suffit :

```sh
claude mcp add pdf-star -s user -- node /chemin/vers/pdf_star/mcp/server.mjs
```

Le serveur MCP relaie chaque appel vers l'appli en cours d'exécution ; si elle est fermée, il la lance (l'app installée dans `/Applications` si elle existe, sinon la version de développement du dépôt).

**Outils** (36) — lecture : `list_documents`, `get_view_state`, `get_selection`, `read_text`, `search`, `get_outline`, `list_annotations`, `get_form_fields`, `render_page` (renvoie une image de la page, éventuellement zoomée sur une zone) ; navigation : `go_to_page`, `set_zoom`, `set_scroll_mode` ; annotation : `highlight_text`, `highlight_selection`, `highlight_area`, `add_note`, `add_text`, `add_image`, `delete_annotation`, `fill_form` ; caviardage : `redact_text`, `redact_area`, `redact_selection` ; pages : `rotate_pages`, `delete_pages`, `move_pages`, `reorder_pages`, `insert_pdf`, `insert_blank_page`, `extract_pages`, `merge_files` ; divers : `ocr`, `undo_last_edit`, `open_document`, `close_document`, `save`.

**Coordonnées** : en « points de vue » — la page telle qu'affichée à 100 % (rotation comprise), origine en haut à gauche, y vers le bas, 1 unité = 1 point PDF. Une image `render_page` à l'échelle *s* a donc pixel = point × *s*.

**Les modifications ne touchent pas le disque** tant que `save` n'est pas appelé (ou Cmd+S) : elles marquent le document comme modifié, comme une édition à la main.

Le détail de chaque outil (paramètres, valeurs renvoyées, limites, pièges) est dans [README_for_llms.md](README_for_llms.md).

## Caviardage

`redact_text` {query, pages?, matches?, fill?}, `redact_area` {page, x, y, width, height, fill?} et `redact_selection` {fill?} **retirent le contenu de la page** au lieu de le recouvrir : une fois enregistré, le texte caviardé n'est plus ni visible, ni cherchable, ni copiable, et il n'est plus nulle part dans le fichier. `matches` numérote les occurrences comme `search` (mêmes `query` et `pages`) ; `fill` vaut `white` (défaut), `black`, `none` ou une couleur hexadécimale. Comme les autres éditions, c'est annulable par `undo_last_edit` tant que le document n'est pas enregistré.

Ce qui est retiré sous la zone :
- **texte** : chaque glyphe que la zone touche, y compris dans les XObjects de formulaire (en-têtes partagés : seule la page visée change). Pour `redact_text` et `redact_selection`, la zone est d'abord recalée sur les glyphes exacts, si bien que les caractères voisins restent, même en italique ou crénés ;
- **images** : les pixels dans la zone sont effacés (blanc) ; une image partagée avec d'autres pages est d'abord dupliquée, les autres pages gardent la leur ;
- **dessins vectoriels** : ceux entièrement dans la zone (un tracé qui en dépasse reste entier) ;
- **annotations** qui chevauchent la zone (surlignage, note, texte libre…) et leurs pop-ups, ainsi que la vignette de la page. Les champs de formulaire restent (les supprimer casserait le formulaire) : ils sont signalés dans `form_fields_not_redacted`.

Le fichier est réécrit en entier (pas de mise à jour incrémentale) et les objets devenus orphelins sont supprimés : les révisions antérieures ne survivent pas.

Moteur : [PDFium](https://pdfium.googlesource.com/pdfium/) (le moteur PDF de Chrome) compilé en WebAssembly par [@embedpdf/pdfium](https://www.npmjs.com/package/@embedpdf/pdfium) (MIT, version épinglée), sans dépendance native. pdf-lib sait réécrire une page mais pas dire quel glyphe d'une chaîne est où ; PDFium, si.

## Architecture

```
src/main/main.js           fenêtres, menus, fermeture, aiguillage des appels MCP vers la bonne fenêtre
src/main/protocol.js       protocole pdfstar:// : sert le viewer, nos fichiers et les PDF locaux depuis une seule origine
src/main/bridge-server.js  serveur JSON-RPC sur 127.0.0.1, jeton dans ~/.pdf_star/bridge.json (mode 600)
src/main/pdfops.js         éditions avec pdf-lib (pages, annotations avec apparence, formulaires, couche OCR, finitions du caviardage)
src/main/redact.js         caviardage avec PDFium (WebAssembly) : recalage sur les glyphes, retrait du contenu
src/main/ocr.js            tesseract.js
src/preload/preload.cjs    API minimale exposée à la page (window.pdfstar)
src/renderer/boot.js       active les fonctions expérimentales de pdf.js avant son démarrage
src/renderer/strings.mjs   tous les textes affichés, en anglais et en français (menus, dialogues, messages)
src/renderer/bridge.mjs    sauvegarde, état « modifié », défilement, et les gestionnaires des outils MCP côté fenêtre
src/renderer/forms.mjs     champs des formulaires XFA et chiffrés, remplis par pdf.js au lieu de pdf-lib
mcp/server.mjs             serveur MCP stdio
vendor/pdfjs               viewer pdf.js 6.4.299 (distribution officielle, non modifiée)
```

**Le choix clé** : les éditions demandées par le MCP passent par pdf-lib (le PDF est modifié puis rechargé à la même page et au même zoom), tandis que les éditions à la main restent celles de pdf.js. Les deux convergent à l'enregistrement : les annotations natives non enregistrées sont intégrées avant chaque édition MCP, donc rien ne se perd. Contrepartie : une édition MCP vide la pile d'annulation native de pdf.js ; `undo_last_edit` (et *Édition › Annuler*) défait les éditions MCP.

**Une exception, les formulaires que pdf-lib abîmerait** : `fill_form` sur un formulaire XFA ou chiffré passe par pdf.js. pdf-lib réécrit tout le fichier, ne sait pas écrire le chiffrement, et ne remplit que les champs AcroForm alors qu'Adobe lit les données XFA. pdf.js ajoute une mise à jour incrémentale qui écrit aussi les données XFA, et laisse intacts les octets d'origine, donc la signature des droits d'utilisation qui les couvre.

**Pourquoi un verrou de sauvegarde** : `PDFViewerApplication.close()` de pdf.js sauvegarde automatiquement un document modifié, et chaque rechargement passe par là ; `bridge.mjs` neutralise cette sauvegarde pendant ses propres rechargements pour ne jamais écraser le fichier dans ton dos.

**Sécurité** : le pont entre le serveur MCP et l'appli n'écoute que sur `127.0.0.1`, sur un port tiré au hasard, et exige un jeton aléatoire régénéré à chaque lancement, lisible seulement par ton utilisateur (`~/.pdf_star/bridge.json`, mode 600).

## Tests

```sh
npm test                                   # tests unitaires de pdfops et des formulaires (sans l'appli)
node scripts/mcp-smoke.mjs fichier.pdf     # bout en bout : client MCP → serveur → appli
```

## Limites connues

- Le texte ajouté (`add_text`, couche OCR) utilise Helvetica standard : accents français OK, mais pas les symboles hors latin étendu (remplacés par « ? »).
- Le surlignage par `highlight_text` mesure les caractères avec les polices du PDF chargées par pdf.js : très précis sur les pages déjà affichées, approximatif d'environ 1 point ailleurs.
- La qualité de l'OCR dépend de la résolution du scan (300 dpi recommandé).
- Formulaires XFA : PDF Star les remplit mais n'exécute pas leurs scripts. Les boutons de validation, les champs calculés et les codes-barres ne marchent que dans Adobe Reader. Les PDF chiffrés (la plupart des formulaires administratifs) peuvent être remplis et enregistrés, mais les autres éditions MCP (annotations, pages, caviardage) échouent sur eux, faute pour pdf-lib de savoir écrire le chiffrement.
- `render_page` sur un formulaire XFA dynamique fait une capture de la page telle qu'affichée. La vue de l'utilisateur saute un instant sur cette page, et la résolution est limitée par la taille de la fenêtre.
- Caviardage : seul le contenu des pages est traité. Un texte repris ailleurs (métadonnées, signets, texte alternatif d'un PDF balisé, valeur d'un champ de formulaire) reste où il est. Sur une page scannée, c'est l'image qu'il faut caviarder (`redact_area`), la couche OCR seule ne suffit pas. Si une même image apparaît deux fois sur une page, les deux placements perdent les pixels effacés.

## Licence

[MIT](LICENSE). pdf.js (`vendor/pdfjs`) est sous licence Apache 2.0, voir `vendor/pdfjs/LICENSE`.
