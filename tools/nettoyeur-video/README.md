# REMOVE AI FILTER

Retire les **Content Credentials (C2PA)**, les métadonnées **Adobe XMP** et les autres métadonnées de fichier des vidéos MP4 / MOV / M4V et des images JPG / PNG.

- Aucun réencodage : l'image et le son sont copiés tels quels (qualité identique, pixels identiques, traitement instantané).
- 100 % local : le fichier est traité en JavaScript dans le navigateur, rien n'est envoyé sur un serveur.
- Aucune dépendance, aucune étape de build : `index.html` (page), `core.js` (moteur de nettoyage), `single.js` (fichier par fichier), `batch.js` (traitement par lot).
- Le type réel du fichier est reconnu à ses premiers octets, pas à son extension.

## Deux modes

**Fichier par fichier** : déposez quelques vidéos ou images, chaque fichier affiche ce qui a été trouvé et se télécharge nettoyé.

**Traitement par lot** : pour des dossiers entiers (Chrome ou Edge sur ordinateur).

1. Choisissez (ou glissez) le dossier à traiter : tous les MP4, MOV, M4V, JPG et PNG qu'il contient, sous-dossiers compris, sont listés. Les fichiers cachés (dont les `._fichier.mp4` créés par macOS sur les disques externes) sont ignorés.
2. Choisissez un dossier de sortie. Les fichiers qui portaient des Content Credentials ou une mention d'IA y sont écrits nettoyés, **tous dans ce seul dossier** ; deux fichiers de même nom venant de sous-dossiers différents deviennent `clip.mp4` et `clip (2).mp4`. Une case permet de copier aussi les fichiers sans Content Credentials.
3. Lancez. Un rapport `rapport-remove-ai-filter-AAAA-MM-JJ-HHhMM.csv` est enregistré dans le dossier de sortie à la fin (ou à l'arrêt) : une ligne par fichier, avec son dossier d'origine, la présence de Content Credentials, la mention d'IA (« Généré par IA », « Contient des éléments générés par IA »…), les outils détectés, ce qui a été retiré et le nom du fichier produit. Il s'ouvre dans Excel ou Google Sheets ; « Copier le tableau » permet aussi de le coller directement.

Sans dossier de sortie, l'outil fait seulement l'analyse et le rapport, ce qui permet de savoir où se trouvent les Content Credentials avant d'écrire quoi que ce soit.

Optimisé pour les gros volumes :

- L'analyse ne lit que l'en-tête de chaque fichier ; plusieurs fichiers sont analysés en même temps.
- Les fichiers nettoyés sont écrits **directement sur le disque, en flux** : une vidéo de plusieurs gigaoctets n'est jamais chargée en mémoire et ne passe pas par un téléchargement ni par un zip.
- Les originaux ne sont jamais modifiés, et un fichier existant n'est jamais écrasé. L'outil refuse que le dossier de sortie soit le dossier source ; s'il se trouve à l'intérieur, il est exclu de l'analyse.
- **Reprise** : après un arrêt (bouton « Arrêter », onglet fermé, ordinateur éteint), relancez le même traitement : les fichiers déjà présents dans la sortie (même nom, même taille) sont ignorés.
- L'écran est maintenu allumé pendant le traitement, quand le navigateur le permet.

Les dossiers partagés par lien (NetExplorer, Google Drive…) doivent d'abord être téléchargés ou synchronisés sur l'ordinateur. Chrome refuse aussi certains dossiers système : dans ce cas, choisissez un sous-dossier. Dans Firefox et Safari, le mode lot fait l'analyse et le rapport, mais ne peut pas écrire les fichiers nettoyés dans un dossier.

## Ce qui est retiré

### Vidéos (MP4, MOV, M4V)

| Élément | Détail |
|---|---|
| Manifeste C2PA | boîte `uuid` C2PA (outil utilisé, mentions d'IA générative, historique d'édition) |
| XMP Adobe | boîte `uuid` XMP et `udta/XMP_` |
| Métadonnées | boîtes `udta`, `meta`, `free`, `skip`, `wide` |
| Dates | dates de création / modification (`mvhd`, `tkhd`, `mdhd`) |
| Encodeur | nom du gestionnaire (`hdlr`), nom du compresseur et code fabricant (`stsd`) |

Les offsets des échantillons (`stco` / `co64`) sont recalculés, et l'index (`moov`) est placé en début de fichier pour une lecture plus rapide en ligne.

### Images JPEG

| Élément | Détail |
|---|---|
| Manifeste C2PA | segments `APP11` (JUMBF) |
| EXIF et XMP | segments `APP1` (appareil, logiciel, dates, position GPS, miniature, XMP Adobe) |
| IPTC / Photoshop | segment `APP13` |
| Divers | commentaires (`COM`), autres segments `APPn`, miniature JFXX, données après la fin de l'image (photos animées…) |

Conservés : `APP0` JFIF, le profil de couleur (`APP2` ICC) et le segment `APP14` Adobe, nécessaires pour afficher les bonnes couleurs. Si la photo avait un sens de rotation EXIF, un EXIF minimal ne contenant que ce sens est réécrit, pour qu'elle ne s'affiche pas tournée.

### Images PNG

| Élément | Détail |
|---|---|
| Manifeste C2PA | bloc `caBX` |
| Textes | blocs `tEXt`, `zTXt`, `iTXt` (XMP Adobe, logiciel, prompts de génération Stable Diffusion / ComfyUI…) |
| EXIF et dates | blocs `eXIf` et `tIME` |
| Divers | tout autre bloc facultatif, données après la fin de l'image |

Conservés : les blocs nécessaires à l'affichage (image, palette, transparence, gamma, profil de couleur, HDR, animation APNG).

**Limites** : seules les métadonnées du fichier sont modifiées. Un filigrane invisible intégré dans les pixels eux-mêmes (comme SynthID de Google) n'est pas touché. Les MP4 fragmentés (streaming) ne sont pas pris en charge.
