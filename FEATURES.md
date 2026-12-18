# Inventaire des comportements

Ce document liste tout ce que fait le watcher, y compris ce qu'il ne fait pas
exprès et ce qu'il ne sait pas encore faire. Chaque entrée est marquée
**[fait]** ou **[à faire]**.

---

## 1. Audit du parc (`src/audit.ts`)

**[fait]** Strictement en lecture. Le seul appel non-GET est l'échange du token
d'authentification, qui ne modifie rien. Aucune variable, aucun déploiement,
aucune application n'est touché.

**[fait]** Une seule dépendance, `yaml`, pour lire les régions du manifeste.
Node exécute le TypeScript nativement, sans étape de build.

**[fait]** Balaye les régions passées par `--region`, option répétable, à défaut
celles que déclare le manifeste, et liste toutes les applications accessibles
avec le token. Filtrable par `--app`.

**[fait]** Reconnaît les buildpacks officiels en listant les dépôts de
l'organisation Scalingo sur GitHub, pas via une liste figée. 41 dépôts au
dernier relevé. Accepte un `GITHUB_TOKEN` pour éviter la limitation de débit.

**[fait]** Détermine dynamiquement si un buildpack expose une variable de
version, en cherchant l'expansion `${<NOM>_VERSION:-` dans son `bin/compile`.
Cela évite tout registre à maintenir et fonctionne sur les buildpacks tiers.
Validé sur 14 dépôts réels sans écart : `metabase`, `grafana`, `nginx`, `clamav`,
`logstash`, `geoserver`, `opensearch-dashboards` en exposent une, `nodejs`,
`python`, `apt`, `jvm-common`, `multi-buildpack` non.

**[fait]** Reconstruit la liste des buildpacks réellement utilisés en analysant
les logs du dernier build (`Downloading Buildpack:` et `Using branch:`). C'est le
seul moyen de voir le contenu du `.buildpacks`, que l'API n'expose pas. Se
désactive avec `--no-build-log` pour aller plus vite.

**[fait]** Retombe sur `BUILDPACK_URL` quand aucun log n'est exploitable, en
signalant que la source est moins fiable.

**[fait]** Relève dans le même journal ce que les buildpacks ont installé : le JDK
de `Scalingo/buildpack-jvm-common` et le binaire d'`oauth2-proxy-buildpack`, avec
l'image de pile du build, lue sur le déploiement. Seulement quand ce dernier
déploiement a réussi : un build raté annonce déjà ce qu'il aurait installé, alors
que Scalingo garde les conteneurs précédents. L'audit ne prévoit pas ce qu'un
rebuild installerait. La majeure du JDK est fixée par le `system.properties` du
dépôt applicatif, que l'audit ne connaît pas, puisqu'il balaye aussi les
applications hors du manifeste. Ce verdict vit dans la convergence, section 8.

**[fait]** Compare les versions à l'intérieur de leur ligne uniquement. Metabase
publie `0.x` pour l'OSS et `1.x` pour l'Enterprise, ce sont deux lignes
distinctes qu'il n'y a aucun sens à comparer. Le nombre de composants qui forment
une ligne est déclaré par outil.

**[fait]** Quinze types de constats : version couverte par un avis de sécurité de
son dépôt amont, avis dont la plage de versions n'a pas pu être lue, variable de
version absente, variable flottante (`*` ou `latest`), buildpack non épinglé,
retard dans la ligne majeure, ligne majeure en retard, ligne majeure absente des
releases amont, base de données montable, dernier déploiement en échec,
application jamais déployée, application arrêtée ou en échec, application
dormante au-delà de 180 jours, source de releases inconnue, erreur de collecte.
Les deux premiers sont rendus en tête, étant ce que l'audit a de plus urgent à
dire. L'énumération en annonçait neuf, pour une table qui en portait treize.

**[fait]** L'audit rend le même verdict de sécurité que la convergence, par le
même relevé des avis du dépôt amont, et sur la version qu'il vient de lire sur
l'application. Les détails de ce relevé sont en section 8.

**[fait]** Le constat de buildpack non épinglé est agrégé par buildpack et non
par paire application-buildpack, sinon il produit des dizaines de lignes
illisibles.

**[fait]** Deux sorties simultanées : inventaire lisible sur la sortie d'erreur,
JSON complet sur la sortie standard avec `--json`. Donc
`node src/audit.ts --json > inventory.json` donne le fichier et l'affichage.

**[fait]** Tolérance aux pannes par application : une erreur sur une application
est consignée et n'interrompt pas l'audit.

---

## 2. Manifeste (`manifest.yaml`)

**[fait]** Format YAML, seul fichier édité à la main ou par Renovate.

**[fait]** Schéma JSON complet (`schema/manifest.schema.json`), avec description
de chaque champ, contraintes de forme et exemples. Rattaché au manifeste par une
directive `yaml-language-server`, donc validation et autocomplétion dans
l'éditeur. Un manifeste généré par `init` désigne le schéma par son URL au tag de
la version de l'outil qui l'a produit.

**[fait]** Validation à chaque chargement par l'apply, avec sortie en erreur et
liste des écarts. Également disponible seule via `--validate`, qui contrôle en
plus les annotations Renovate et les entrées de lock orphelines.

**[fait]** Premier manifeste écrit depuis l'état réel par `init`, sans rien
modifier sur Scalingo. Chaque application dont une variable désigne un outil
connu est décrite telle qu'elle tourne : version de l'outil, dépôt et branche
liés, sha du dernier déploiement, version de sa base. Les applications sont
rangées par région puis par nom, ordre à relire avant le premier apply. Un
manifeste existant n'est écrasé qu'avec `--force`. La commande d'amorçage du
lock est affichée, pas lancée.

**[fait]** `init` écarte, en le disant, une application dont la version est
flottante, qui n'a pas de dépôt lié, dont le dépôt est lié sans branche, ou
dont le dernier déploiement ne désigne pas un commit. Seule la variable de l'outil est lue dans l'environnement de
l'application, qui contient ses secrets en clair.

**[fait]** `init` compare le propriétaire de chaque application au compte de
l'accès. Une application dont ce compte n'est pas propriétaire est écrite en
pause, avec un commentaire qui nomme son propriétaire. Derrière le proxy, le
compte n'est pas lisible : `init` le dit une fois et ne déduit aucune pause.

**[fait]** L'ordre du tableau `apps` est l'ordre de déploiement, de la moins
critique à la plus critique.

**[fait]** Politique globale dans `defaults`. Le preset `base` la relit dans le
texte brut du manifeste et la porte dans le `depType` de chaque version d'outil
(`outil minor=auto major=pr`). Le preset de l'outil en tire l'automerge, seul
`metabase` le fait aujourd'hui. Une politique écrite sous une forme que Renovate
ne lit pas, en style flow par exemple, est signalée par `--validate`.

**[fait]** Politique par application. Le `depName` vu par Renovate est le nom de
l'application Scalingo, pas le dépôt amont, donc une exception pour une seule
instance s'écrit comme une règle nominative (`matchDepNames`) dans le
`renovate.json` du consommateur.

**[fait]** Deux valeurs de politique seulement, `auto` et `pr`. Refuser une
montée consiste à ne pas fusionner la pull request.

**[fait]** Pause par application (`paused: true`) : l'application est lue à
chaque passage et jamais écrite. Son état, sa version, son commit et sa base sont
relevés, et son entrée de lock suit ce réel, comme sous `--reconcile` : les
failles signalées et le tableau de bord portent sur ce qui tourne, et à la
reprise le plan part d'un état juste. Ni déploiement, ni variable, ni
sauvegarde, ni montée ou proposition de montée de base, ni quarantaine. Un écart
avec le manifeste est affiché dans le plan et le tableau de bord (`en pause, en
écart`), sans action. Usage visé : suivre une application dont le compte de
l'accès n'est que collaborateur. Renovate ne propose aucune montée pour elle :
lever la pause lui rend ses montées au passage suivant.

**[fait]** Mode de sauvegarde par application : `required` ou `not-available`.
Cette seconde valeur se pose consciemment après vérification, jamais par défaut.

**[fait]** Fenêtre de garde par application, `settle: {window: <secondes>}`,
posable aussi dans `defaults`. Elle fait relire l'application pendant ce temps
après un déploiement conclu réussi, et le succès n'est consigné que si rien ne
l'a fait redémarrer. Absente, elle vaut 120 secondes. La surcharge se fait en
bloc, un objet ne s'héritant pas clé par clé. `window: 0` retire l'attente, pas
le contrôle de l'état des conteneurs qui la conclut.

**[fait]** Chaque application déclare son dépôt applicatif et sa branche
indépendamment : deux applications d'un même parc peuvent suivre deux dépôts
différents.

**[fait]** Les commentaires d'annotation portent la source des versions et sont
fonctionnels. Les supprimer coupe la veille silencieusement.

**[fait]** Région libre, de la forme `^[a-z0-9-]+$` : le schéma ne fige aucune
liste. Elle finit dans un nom d'hôte, rien d'autre n'y entre.

**[fait]** Un module par outil, sous `src/tools`, partagé par l'audit, l'apply
et `init`, dit où l'outil publie ses versions, indexé par sa variable de
version. Le champ `tool.upstream` le complète pour un outil sans module, ou le
surcharge. Le titre de section du rapport et les liens de release en dérivent.

**[fait]** Un champ renommé reste accepté sous son ancien nom, avec un
avertissement au `--validate` et au plan. Les deux noms présents et en
désaccord sont refusés. Aucun renommage n'est en vigueur à ce jour : le
mécanisme existe pour qu'une montée de l'outil ne casse aucun manifeste.
Les champs que Renovate, `--validate` et `--propose-db` relisent dans le texte
brut (`app`, `paused`, `source.branch`, `source.sha`, `tool.version`,
`database.version` et leurs parents) en sont exclus : le moteur refuse un alias sur eux.

---

## 3. Lock (`lock.json`)

**[fait]** Généré, jamais édité à la main. Format JSON.

**[fait]** Consigne, par application : le dépôt applicatif et son SHA déployé, la
variable de version et sa valeur, les buildpacks réellement utilisés au dernier
build, l'identifiant et le statut du dernier déploiement, la dernière sauvegarde,
et l'éventuelle quarantaine.

**[fait]** Écrit uniquement après confirmation du déploiement. Un déploiement en
échec ne met pas à jour la version consignée, il pose une quarantaine.

**[fait]** Écrit par application et non d'un bloc, donc un échec partiel laisse
les autres applications correctement consignées.

**[fait]** Consigne aussi ce que le dernier build réussi a installé, sous
`build` : l'identifiant de ce déploiement, la version de l'outil avec laquelle il
a été fait, l'image de pile lue sur lui, et les runtimes lus dans son journal,
`null` quand le journal n'a pas pu être lu. La version est exacte quand le moteur
a conclu le build. Le relevé la lit sur la variable seulement pour un build
apparu depuis le lock et resté le dernier déploiement. Il la laisse à `null`
derrière un échec, où la variable porte déjà la cible de l'échec, et pour un
build que le lock connaissait sans sa version : un moteur plus ancien recopiait
la variable sans condition, et une montée dont le déploiement n'était jamais
parti y passait pour faite. Un build raté n'y entre jamais. Scalingo garde alors les conteneurs précédents, mais
le journal annonce déjà le nouveau JDK et le déploiement porte déjà la nouvelle
pile : les consigner ferait passer pour à jour une application qui tourne
l'ancien build.

**[fait]** Un journal illisible ne vide plus rien. Il garde les runtimes déjà
lus pour le même déploiement, et le relevé de buildpacks que le lock portait,
comme le chemin de déploiement le faisait déjà pour les buildpacks. Le relevé de
`--reconcile` et celui d'une application en pause écrasaient la liste par un
relevé vide à chaque erreur passagère, et le passage suivant la réécrivait :
chaque aller-retour faisait un commit de lock sans rien de neuf.

**[fait]** `build` ne fait pas monter la version du format. La version ne monte
que pour un champ dont la perte casserait le passage suivant. `build` n'en est
pas : il est optionnel, un lock antérieur reste lisible, et un moteur plus ancien
le perd à la réécriture. Le relevé suivant le reconstitue sur le dernier
déploiement réussi, même derrière un échec. La quarantaine d'un rebuild porte
`rebuild: true`, qu'un moteur plus ancien conserve en recopiant la quarantaine
telle quelle. L'opération en vol d'un rebuild porte aussi `rebuild: true`, dans
le lock en version 2 du déploiement asynchrone. Les deux sont sortis dans la
même version de l'outil : aucun moteur publié ne lit une version 2 sans
connaître cette marque.

**[fait]** N'est réécrit que si l'état a réellement changé. Son horodatage date
le dernier changement, pas la dernière vérification : sinon la réconciliation
produisait un commit toutes les deux heures pour déplacer une date, soit douze
par jour sans aucune information.

**[fait]** Amorçage sur un parc existant avec `node src/apply.ts --adopt` :
relève l'état réel via l'API et écrit le lock sans rien déployer. Signale les
écarts constatés avec le manifeste. Un amorçage qui ne relève aucune
application échoue au lieu d'annoncer un lock amorcé.

**[fait]** Format versionné. Le moteur refuse un lock d'une version plus récente
que celle qu'il sait lire : un moteur plus ancien réécrirait le lock sans les
champs qu'il ne connaît pas, et les perdrait.

**[fait]** Version 2 : le lock porte aussi l'opération en vol de chaque
application (`inflight` : étape, identifiants Scalingo, cible, début de l'étape,
mode du passage qui l'a lancée) et le déploiement en cours sur le parc
(`rollout`). Un moteur en version 1 les effacerait en réécrivant le lock, puis
relancerait ce qui tourne déjà : il refuse donc un lock en version 2. Le lock
n'est écrit en version 2 que tant qu'il porte un tel état. Au repos, il repasse
en version 1, sans clé `rollout` : un retour arrière de l'outil, ou un appelant
resté épinglé plus bas, continuent de le lire.

**[fait]** Écrit à chaque passage et non à la fin du job. Un job coupé en pleine
vague laisse à `commit-lock` ce qui est en vol, que le passage suivant reprend
au lieu de tout relancer.

**[fait]** Le lock revient dans le dépôt même quand une partie des applications
a échoué. Un push refusé, parce qu'une fusion est arrivée pendant la
convergence, est rejoué par-dessus après `pull --rebase`, trois tentatives au
plus. Un lock qui ne revient pas fait échouer le job : la prochaine exécution
repartirait sinon d'un état périmé sans que personne ne le voie.

**[fait]** Deux écritures concurrentes du lock s'arbitrent par sa date au lieu
d'échouer. Quand le distant a lui aussi modifié le lock, le rebase conflicte, et
comme le conflit est déterministe les trois tentatives échouaient à l'identique :
elles ne retardaient l'échec que de quarante-cinq secondes. Le cas n'a rien
d'exceptionnel, un cron parti pendant qu'une vague finissait suffit, et c'est
arrivé le 2026-10-30. Un lock est un état relevé, pas un travail humain : il ne
s'arbitre pas ligne par ligne, c'est le relevé le plus récent qui vaut, et
`generatedAt` dit lequel l'est sans supposer que ce soit celui du passage en
cours. Le relevé le plus récent est reposé par-dessus le commit concurrent, qui
reste dans l'historique. Quand c'est le distant qui est le plus récent, le relevé
du passage est abandonné avec un avertissement et sans échec : il n'y a rien à
sauver, son état est antérieur.

**[fait]** Un conflit sur un autre fichier que le lock n'est pas arbitré. Il
garde les trois tentatives puis l'échec : ce n'est pas un état relevé, et ce
n'est pas au watcher de trancher.

---

## 4. Veille (presets `renovate/`)

**[fait]** Deux gestionnaires personnalisés de type regex, qui lisent le
manifeste, dans le preset `base`. La source des versions est écrite dans le
fichier lui-même et réinjectée par patron, donc ajouter un nouvel outil ne
demande aucune modification de configuration. Le motif de fichier couvre un
manifeste hors de la racine.

**[fait]** Suivi du dépôt applicatif via la source `git-refs` avec épinglage de
condensat : la branche sert de valeur courante, le SHA de condensat courant.
Renovate propose le nouveau SHA quand la branche avance.

**[fait]** Une application en pause n'est visée par aucune montée. Chaque
gestionnaire isole d'abord le bloc de l'application, ses lignes qui ne
commencent pas par un tiret, puis y relève `paused: true`. Le `depType` reçoit
alors ` en pause` (`source en pause`, `outil minor=auto major=pr en pause`), et
une règle du preset `base` désactive ces dépendances. Sans elle, une montée
fusionnée seule réécrirait le manifeste sans rien déployer. `--validate` refuse
une pause que ces expressions ne relisent pas (`paused: True`, un alias) et un
bloc qu'une ligne en tiret couperait.

**[fait]** Suivi de la version de l'outil via `github-tags`. Les releases GitHub ne
suffisent pas : Metabase n'en publie que pour les versions à trois nombres, si bien
que `v0.64.3.4` et `v0.64.4.2` existent en tags et se téléchargent tout en restant
invisibles de `github-releases`. Un parc épinglé sur une version à quatre nombres ne
recevait alors plus aucune proposition, la plus haute release connue étant inférieure
à sa version en service, et ce silence ressemblait à « rien à faire ». Les tags sont
un sur-ensemble des releases, et le versionnage sur mesure écarte seul les
préversions et les étiquettes mobiles.

**[fait]** La veille de Metabase est bornée à sa ligne de support long par
`allowedVersions`. C'est le prix de `github-tags` : les tags exposent la ligne
suivante, que les releases n'exposaient pas, et celle-ci peut être hors support long
avec une fin de vie plus proche que la ligne en service. Sans cette borne, le tableau
de bord porterait une montée permanente invitant à quitter le support long, soit
exactement l'alerte qu'on apprend à ignorer. La borne s'édite à la main au changement
de ligne, environ une fois l'an, et c'est la veille de fin de vie du moteur qui
signale ce moment : rien ne le disait auparavant.

**[fait]** Les règles de Metabase ne filtrent pas la source des versions, seulement
le nom du paquet. Un parc dont le manifeste porte encore l'ancienne annotation garde
donc sa politique, et déplacer la source une nouvelle fois ne demandera pas de
retoucher ces règles.

**[fait]** Versionnage sur mesure pour Metabase, dans le preset `metabase`, avec
un groupe `compatibility` qui isole les lignes OSS et Enterprise. Il ramène sa
numérotation au contrat de la politique commune : le deuxième chiffre est une
montée fonctionnelle (`minor`, 0.64 vers 0.65), le troisième et le quatrième
des correctifs (`patch`, 0.64.3 vers 0.64.4 comme 0.64.4.3 vers 0.64.4.4).
Jusqu'à la v1.3, ce versioning faisait du deuxième chiffre un `major` et du
troisième un `minor`, et les règles de fusion étaient propres à Metabase. Le
classement correctif ou montée est resté le même.

**[fait]** Délai de décantation de cinq jours avant toute proposition d'une
version d'outil, pour ne pas déployer une release publiée le matin même.

**[fait]** Fusion automatique sur les correctifs, pull request sur les montées
fonctionnelles, jamais de fusion seule d'une rupture. Ces règles vivent dans le
preset `politique`, commun à tous les outils, et sont restreintes au manifeste :
une mise à jour de l'outil lui-même n'est jamais fusionnée seule. Chaque preset
d'outil l'étend pour son seul dépôt, `./politique(metabase/metabase)`, après un
versioning qui fait de `patch` un correctif et de `minor` une montée. Un outil
sans preset reste en semver, sans fusion automatique.

**[fait]** Correctifs et montées fonctionnelles d'un même outil partent dans des
branches séparées (`separateMinorPatch`) : sinon Renovate ne propose que la plus
haute des deux, et un correctif attendrait la relecture d'une montée. Les
branches de groupe s'appellent `renovate/patch-correctifs-outils` et
`renovate/montee-fonctionnelle-des-outils`. Jusqu'à la v1.3, c'étaient
`renovate/correctifs-outils` et `renovate/major-montee-fonctionnelle-des-outils`,
et la montée des presets ferme une fois les pull requests ouvertes sous ces
noms pour les rouvrir sous les nouveaux.

**[fait]** Jamais de fusion automatique sur un changement de SHA : un condensat
n'a ni version sémantique ni journal des modifications, donc rien à classifier.

**[fait]** Les alertes de vulnérabilité sont étiquetées `securite`. Elles ne
sont pas fusionnées d'office. Renovate applique ce réglage à toute dépendance,
scalingo-watcher compris chez un consommateur, par-dessus ses règles.

**[fait]** Chaque entrée est nommée par son application. Sans cela le tableau de
bord affichait plusieurs fois `metabase/metabase v0.63.15` sans dire de quelle
instance il s'agissait, et les pull requests étaient tout aussi muettes. Le nom
du dépôt amont reste utilisé pour interroger la source des versions, il n'est
simplement plus ce qui est affiché.

**[fait]** Les deux axes sont étiquetés `source` et `outil` via le type de
dépendance, ce qui les sépare visuellement dans le tableau de bord. Le type
`outil` porte en plus la politique relue dans le manifeste
(`outil minor=auto major=pr`).

**[fait]** Les mises à jour sont groupées par nature, donc une seule pull request
pour les correctifs de tout le parc, une autre pour une montée fonctionnelle, une
troisième pour les dépôts applicatifs. Sans groupement, nommer chaque entrée par
son application en aurait produit une par instance.

**[fait]** Messages de commit explicites plutôt que le libellé générique de
Renovate : `monter Metabase en v0.63.16`, ou `monter le dépôt applicatif
alpha-metabase, branche main, en 4b7c2f1`.

**[fait]** Les mises à jour de l'outil sont suivies par le preset `watcher` : sha
des actions appelées (gestionnaire `github-actions`) et tag des presets
(gestionnaire `renovate-config`), avancés ensemble dans une pull request
`scalingo-watcher`, dès la release, jamais fusionnée seule. Les
actions sont épinglées par sha avec la version en commentaire.

**[fait]** Cette pull request attend toujours une fusion humaine, quelle que
soit la politique du manifeste. `defaults.policy` règle les versions des outils
déployés, jamais celle de scalingo-watcher. Une version de l'outil s'exécute
avec les secrets du parc (accès à Scalingo ou clé du proxy, jeton Tchap). Une
release fautive, fusionnée seule, agirait sur tout le parc dès le passage
suivant. La relecture du CHANGELOG dans la pull request est donc le seul point
d'arrêt. Pour la même raison, aucun délai de décantation ne s'y applique : un
parc doit pouvoir prendre un correctif de l'outil dès sa publication, et les
cinq jours du preset `base` restent réservés aux versions des outils déployés.

**[fait]** Le consommateur n'active que `custom.regex`, `github-actions` et
`renovate-config`. Le fuseau reste dans sa configuration : les presets ne
portent que ce qui dépend de l'outil.

**[fait]** Le titre, l'en-tête et le pied du tableau de bord Renovate, ainsi que
la plage de fusion automatique (`automergeSchedule`, entre 2h et 6h dans le
fuseau du parc), vivent dans le preset `base`. Le texte cite le délai de
décantation, l'éclaireur, les trois déploiements de front et cette plage : ce
sont des comportements de l'outil, et un texte recopié dans chaque parc
divergeait à la première évolution. Un parc créé depuis le starter affichait
ainsi le tableau de bord par défaut de Renovate, faute de textes. Un parc peut
toujours redéclarer ces clés, mais il les remplace en entier et ne reçoit plus
leurs mises à jour. Renovate retrouve son issue par le titre : un parc qui
change de titre renomme d'abord son issue existante, sinon il en obtient une
seconde.

**[fait]** Le pied du preset commence par la case de relance
(`<!-- manual job -->`), recopiée mot pour mot. Ce n'est pas Renovate qui
l'écrit mais le pied par défaut de Mend, sur l'app hébergée comme sur Renovate
CE : un pied défini par le parc le remplace et la case disparaît. Cochée, elle
lance un passage sans attendre le planning de l'instance. Le texte ne commence
pas par `---` : Renovate en place déjà un devant le pied.

---

## 5. Déploiement (`src/apply.ts`)

**[fait]** Mode plan (`--dry-run`) qui n'écrit jamais rien. Sans token il
fonctionne hors ligne ; avec un token il lit en plus l'état réel des
applications, pour ne pas annoncer un déploiement sur une instance éteinte.

**[fait]** Mode validation seule (`--validate`), qui vérifie le manifeste contre
son schéma, ses annotations Renovate et les entrées orphelines du lock, et
s'arrête là. Ni token ni réseau, donc utilisable en intégration continue sur
chaque pull request Renovate.

**[fait]** Filtre par application (`--app`).

**[fait]** Sauvegarde avant tout déploiement quand `backup: required`. Toutes
les bases de l'application sont sauvegardées, pas seulement la première :
n'en traiter qu'une donnerait un filet partiel tout en affichant un succès.
Obtention d'un jeton dédié par addon, déclenchement, puis attente du statut
`done` avec un délai maximal de 30 minutes. Si une sauvegarde échoue, le
déploiement n'a pas lieu.

**[fait]** Une sauvegarde déjà en cours sur l'addon est adoptée au lieu d'en
demander une seconde, que Scalingo refuserait de toute façon. Le watcher ne
garde aucune mémoire d'un passage à l'autre : sans cette adoption, une
sauvegarde qui déborde du délai devient orpheline, le passage suivant en
redemande une et se prend un `400 A backup is running`, et le blocage se
reconduit indéfiniment. Une base de 40 Mo dont la sauvegarde a mis plus d'une
heure a ainsi figé un parc entier.

**[fait]** Écriture de la variable de version en création ou modification
unitaire. Volontairement pas en mise à jour groupée, qui remplacerait le jeu de
variables et effacerait le reste de l'environnement.

**[fait]** Aucun redémarrage parasite : l'API Scalingo ne redémarre pas
l'application lors d'un changement de variable, contrairement au dashboard et à
la CLI. La valeur est posée, puis le build la consomme.

**[fait]** Trois contrôles de cohérence des références avant tout déploiement. Le
premier vérifie que le commit épinglé appartient à la branche que le manifeste
déclare suivre. Le second, plus important, vérifie que le commit **actuellement
déployé** appartient lui aussi à cette branche : si ce n'est pas le cas, ou bien
la branche du manifeste est fausse, ou bien on s'apprête à changer l'application
de branche, et les deux mettent en jeu ce que la branche d'origine apportait.
Une application peut tourner sur une branche dont le `.buildpacks` ajoute un
oauth2-proxy devant Metabase : la redéployer depuis `master` exposerait
l'instance sans authentification, sans que le statut du déploiement le signale.
Rien n'est tenté dans ce cas.

**[fait]** Le troisième de ces contrôles ne regarde plus d'où vient le commit
mais ce qu'il emporte. Les deux premiers ne voient qu'une déclaration
incohérente avec elle-même : une déclaration cohérente mais fausse, branche et
sha d'accord sur un commit qui ne porte pas le même `.buildpacks`, les passe
tous les deux. Le `.buildpacks` est donc lu sur GitHub au commit en service et
au commit visé, et un buildpack que `lock.json` relève en service et que le
commit visé ne déclare plus fait refuser le déploiement. Un fichier absent au
commit visé compte comme un retrait, c'est le cas le plus total ; seule une
panne de GitHub vaut ignorance, et elle s'annonce en échéance.

**[fait]** Après le déploiement, les buildpacks relevés dans le journal du build
sont comparés à ceux du lock, et une disparition met en quarantaine comme les
autres refus de la fenêtre de garde. Il mesure là où le contrôle préalable
déduit, donc il attrape aussi un retrait venu d'ailleurs. Un relevé vide ne vaut
pas disparition : le journal illisible et le journal sans buildpack rendent la
même liste vide, et le relevé précédent du lock est alors conservé plutôt
qu'effacé, sans quoi un seul journal illisible désarmait le contrôle préalable
du passage suivant, qui part de ce relevé.

**[fait]** Aucune valeur n'entre dans une URL de l'API GitHub sans contrôle de
forme. Le manifeste passe le schéma à chaque exécution, mais ni `lock.json` ni
le journal de build : un sha de lock peut valoir un nom de branche ou la chaîne
vide, et un nom de buildpack relevé dans le journal peut être une URL entière
quand la ligne de `.buildpacks` ne pointe pas GitHub. Hors forme, la valeur vaut
ignorance, annoncée quand elle est anormale et silencieuse quand elle est
légitime. Un buildpack hors GitHub n'est donc plus lié dans le tableau de bord,
sa colonne de mise à jour le dit non vérifiable, et son nom est posé en cellule
sans barre verticale ni accent grave, qui couperaient la ligne ou ouvriraient du
markdown dans le corps de l'issue.

**[fait]** Un quatrième contrôle, sur le sens de l'écart et non plus sur sa
cohérence. Une cible du manifeste strictement antérieure à la version que porte
la variable de l'application est refusée au lieu d'être déployée. Le manifeste
dit l'intention, pas la vérité : une application montée à la main avant que le
manifeste ne suive se ferait redescendre au passage suivant, sur une base portant
déjà les migrations de la version supérieure, que l'ancien binaire refuse de
démarrer. C'est arrivé le 2026-10-30, et seule une fusion dans la fenêtre l'a
évité. Le message nomme la variable et les deux versions, et renvoie à l'un des
deux gestes : aligner le manifeste sur ce qui tourne, ou restaurer la base puis
forcer la descente par `--force --app`.

**[fait]** Ce contrôle juge la version en service : celle du build en service
quand le lock la connaît, sinon celle que porte la variable, à condition qu'un
déploiement réussi l'accompagne. Après un échec, la variable porte déjà la cible
ratée sans que le binaire ait changé : refuser le retour en arrière serait
refuser la seule réaction sensée. Le build en service, lui, n'a pas bougé. Un
rebuild raté ne désarme donc pas le contrôle : une cible antérieure au binaire
qui tourne reste refusée, au lieu de partir en première prise en charge avec
une sauvegarde qui remplacerait le point de restauration.

**[fait]** La comparaison est purement numérique, sans égard pour les lignes de
publication. Une descente de majeure est donc refusée comme une autre, et chez
Metabase un passage de l'édition Enterprise à l'OSS l'est aussi, puisque son
numéro est inférieur. Écarter les lignes entre elles inversait les risques : la
descente la plus destructrice, de 12.1 à 11.6, passait quand 12.1.3 vers 12.1.0
était refusée.

**[fait]** Une version en service qui ne se compare pas est tenue pour inconnue,
et la cible est refusée. Le 2026-11-04, la variable portait `latest`, alors
v0.65.2 : v0.64.4.3 est passée sur une base déjà migrée, et Metabase a refusé de
démarrer. `latest`, ou un alias en `.x`, ne dit pas ce qui tourne, donc une
descente y est indiscernable d'une montée. Le message renvoie au journal de
démarrage de l'outil pour relever la version servie, puis à `--force --app`.
Lire cette version avant de décider a été écarté : Metabase la donne à
`/api/session/properties`, muet derrière un oauth2-proxy, et dans sa ligne de
démarrage, dans des journaux hors de portée du proxy et élagués au-delà du débit
d'ingestion, où une ligne absente ne prouve rien. Une variable absente reste
hors du contrôle : c'est un état d'amorçage, qu'il bloquerait sur tout le parc.

**[fait]** Déploiement par archive via `POST /deployments`, avec une URL
d'archive GitHub que Scalingo télécharge lui-même. Aucune clé SSH, aucun dépôt à
héberger, aucun artefact intermédiaire.

**[fait]** Le `git_ref` transmis est le SHA du commit déployé, soit le format
que Scalingo produit lui-même via son intégration SCM. Une étiquette composite
serait plus lisible dans le dashboard mais le champ n'est pas documenté comme
acceptant des caractères arbitraires, et un rejet ferait échouer chaque
déploiement.

**[fait]** Attente du statut final avec un délai maximal de 20 minutes, en
reconnaissant les six statuts terminaux de Scalingo.

**[fait]** Fenêtre de garde après un déploiement conclu réussi, appliquée
d'office. Une application qui n'en déclare aucune reçoit 120 secondes : le
2026-11-04, sur un parc qui n'en déclarait pas, Metabase a refusé de démarrer
en boucle sur une base déjà migrée par une version supérieure, et le résumé a
compté le déploiement réussi pendant que le lock consignait la cible. Le statut `success` ne dit qu'une chose : le conteneur
a répondu sur son port. Metabase ouvre Jetty avant de migrer sa base, donc le
port répond en quelques secondes, Scalingo conclut, puis la migration tourne. Si
elle échoue, le processus sort en code 1 alors que le lock porte déjà `deployed`
et que l'éclaireur a donné son feu vert aux suivantes, parties à trois de front.
La fenêtre se lit après coup, au premier passage qui suit sa fin. Un `crash`,
un `repeated_crash` ou un `restart` de raison `unexpected_failure` daté dans la
fenêtre met l'application en quarantaine comme un échec de déploiement : le lock
ne porte pas la nouvelle version, et l'échec sur l'éclaireur arrête la vague.

**[fait]** Seuls comptent les événements datés entre la fin du déploiement et la
fin du délai de démarrage qui suit la fenêtre. La fin du déploiement
(`finished_at`) et la date d'un événement (`created_at`) viennent toutes deux de
la plateforme : la garde ne compare jamais l'horloge du runner à celle de
Scalingo, sinon pour décider qu'il est temps de conclure, avec quinze secondes de
marge. Le passage qui conclut peut donc venir des heures plus tard sans que la
garde perde quoi que ce soit, et une panne du lendemain n'est pas imputée au
déploiement. Les événements se lisent par pages de cent jusqu'à dépasser la fin
du déploiement : une boucle de crash remplit vite une page, et s'arrêter à la
première aurait laissé passer le crash qui l'a ouverte.

**[fait]** Le contrôle ne connaît rien de l'outil déployé : aucun marqueur, aucun
chemin HTTP, rien que deux routes de la plateforme, `events` et `ps`. Il ne
prouve pas que l'outil a fini de démarrer, il constate qu'il n'est pas tombé dans
le temps qu'on lui a laissé.

**[fait]** Le statut de l'application est relu une dernière fois en fin de
fenêtre, et seuls `crashed` et `stopped` comptent. Il ne pouvait pas porter le
contrôle à lui seul : la plateforme ne marque `crashed` qu'au treizième crash
consécutif, soit plus de quatre heures d'attentes cumulées, et l'application se
lit `running` pendant toute la boucle. Les états transitoires, `booting`,
`restarting` et `scaling`, ne prouvent rien : refuser dessus aurait mis en
quarantaine une application que quelqu'un redimensionne pendant la fenêtre.

**[fait]** Le filtre des événements est étroit par construction : un événement
d'un type inattendu est ignoré, donc une erreur sur les noms surveillés ne peut
que faire manquer un échec, jamais refuser un déploiement sain. En revanche une
réponse sans liste d'événements interrompt, plutôt que de passer pour une
surveillance qui ne regarde rien.

**[fait]** La fenêtre se conclut sur l'état des conteneurs, lu par
`GET /v1/apps/<app>/ps` : chacun doit être `running`. Le statut de l'application
ne le dit pas, il vaut `running` dès qu'un seul conteneur tourne, et
`/containers` ne rend que la formation déclarée, sans état. Un conteneur
`crashed` met en quarantaine tout de suite. Tout autre état laisse attendre, cinq
minutes au plus, et les événements restent relus entre deux lectures : une
boucle de crash se voit là plutôt qu'au bout du délai. Au-delà, l'application est
mise en quarantaine. `stopped` attend aussi, rien ne garantissant que la
plateforme marque l'ancienne formation supprimée avant de la dire éteinte. Les
consoles one-off et les conteneurs supprimés ou créés avant le déploiement ne
comptent pas.

**[fait]** Les deux routes de la fenêtre sont lues une fois avant toute
écriture, sauvegarde comprise. Un `fgp.json` qui ne les couvre pas arrête donc le
passage avant le déploiement. Sans cette lecture préalable, l'application était
déployée, la fenêtre s'interrompait sur le refus du proxy, et le relevé suivant
consignait une cible que rien n'avait contrôlée.

**[fait]** Le relevé ne lève pas une quarantaine sur le déploiement même qu'elle
a jugé. Scalingo dit `success` un déploiement que la fenêtre a refusé : le relevé
horaire concluait la cible atteinte, levait la quarantaine, et le passage suivant
disait conforme une application en boucle de crash. Un autre déploiement réussi
sur la cible, fait hors du watcher, la lève toujours.

**[fait]** Une lecture impossible pendant la fenêtre interrompt au lieu de mettre
en quarantaine. Le refus du proxy, quand `fgp.json` ne couvre pas ses routes,
arrive plus tôt, à la lecture préalable, et son message renvoie à la régénération
des blobs.

**[fait]** Relevé des buildpacks réellement utilisés après un déploiement réussi,
consigné dans le lock à titre d'observation.

**[fait]** Chaque étape est lancée, consignée dans le lock, puis relue au passage
suivant, jamais attendue sur place : sauvegarde demandée ou rattachée, puis
variable et déploiement, puis verdict de la fenêtre de garde. Sans option, la
commande enchaîne elle-même les passages toutes les dix secondes jusqu'à la fin
du déploiement, comme avant. Avec `--async`, elle fait un passage et rend la
main : le job ne paie plus l'attente de Scalingo. Mesuré du 2026-10-22 au
2026-11-18 sur les deux parcs, 83 à 84 % des minutes de CI facturées partaient
dans les seuls runs qui déployaient. Un éclaireur y attendait en moyenne 4,7 min
de sauvegarde, 5,6 min de build et 2,8 min de fenêtre de garde, et quatorze
sauvegardes restées en `scheduled` côté Scalingo y ont brûlé trente minutes
chacune.

**[fait]** `--resume` fait avancer le déploiement en cours sans jamais en ouvrir
un. C'est le passage que relance le relais. Seul un passage ordinaire (cron,
fusion du manifeste, lancement manuel) ouvre un déploiement : un échec de
l'éclaireur ne se rejoue donc sur l'application suivante qu'au passage ordinaire
d'après, comme avant, et non à chaque ping.

**[fait]** Un déploiement s'étale sur autant de passages qu'il faut, avec les
mêmes règles qu'un passage unique : l'éclaireur passe seul, puis trois
applications au plus sont en vol en même temps. Son empreinte résume la portée
(`--app`), le forçage et les cibles des applications hors pause au moment de son
ouverture. Un passage ordinaire qui demande la même chose poursuit le
déploiement ouvert. Un manifeste qui a changé en ouvre un autre, avec son propre
éclaireur, comme un nouveau passage le faisait. Une application traitée dans un
déploiement n'y est pas relancée : une interruption se retente au déploiement
suivant.

**[fait]** Les bornes d'attente dépendent du mode du passage qui a lancé
l'opération, pas de celui qui la relit. En passage enchaîné, trente minutes pour
une sauvegarde et vingt pour un déploiement, comme avant. En `--async`, attendre
ne coûte plus de minutes de CI : six heures pour une sauvegarde et deux pour un
déploiement, au-delà desquelles l'application est interrompue, sans
quarantaine. Un passage enchaîné n'attend que ce qu'il a lancé lui-même : une
opération lancée en `--async` est relue à chacun de ses passages, mais jamais
attendue des heures sous un job.

**[fait]** Tant que rien n'est écrit sur l'application, le manifeste reprend la
main. Une application mise en pause, ou ramenée à une autre cible, pendant que
sa sauvegarde tourne, est abandonnée avant la variable et le déploiement : rien
n'est déployé sur une cible que plus personne ne demande. Une fois le
déploiement lancé, il est mené à son verdict.

**[fait]** Une reprise poursuit le déploiement tel qu'il a été ouvert. Si le
manifeste a changé depuis, elle ne lance plus rien et le dit : la nouvelle cible
attend le passage ordinaire suivant, qui lui désigne son propre éclaireur.
L'éclaireur d'un déploiement attend en outre que plus rien ne soit en vol, y
compris les opérations d'un déploiement précédent : deux applications ne
portent jamais en même temps une cible sans verdict.

**[fait]** Une écriture qui échoue pendant une opération en vol interrompt
l'application, comme avant. Une demande de déploiement acceptée par Scalingo
dont la réponse s'est perdue, rejouée comme une lecture, empilerait un
déploiement par passage.

**[fait]** Après la fin du build, la fenêtre de garde a sa propre échéance pour
les lectures qui échouent, comptée depuis la fin du déploiement : un jour pour
une opération lancée en `--async`, la borne habituelle en passage enchaîné. Un
passage qui conclut tard, faute de ping, ne perd pas le verdict à la première
erreur passagère.

**[fait]** Ce qu'une reprise n'a pas mené à bien, interruption ou rejet, est gardé
dans le déploiement en cours (`rollout.notes`). La reprise ne réécrit pas le
tableau de bord, mais le passage qui le réécrit, à la fermeture ou au passage
ordinaire suivant, le reprend avec le reste : la notification part comme avant.

**[fait]** Une lecture qui échoue pendant une opération en vol laisse
l'application en vol jusqu'à la borne de l'étape. Un 502 passager ne doit pas
abandonner un déploiement que Scalingo mènera à son terme sans nous. Un refus du
proxy, lui, interrompt tout de suite : il ne passera pas tout seul.

**[fait]** Avant de lancer un déploiement, le moteur vérifie qu'aucun ne tourne
déjà sur l'application. Un passage parti d'un lock périmé ne sait pas qu'il a
déjà lancé ce déploiement, Scalingo si : l'application est alors laissée en
l'état au lieu d'empiler un second build derrière le premier.

**[fait]** Le dépôt du parc est récupéré à la tête de sa branche et non au commit
de l'événement. Un passage mis en file derrière un autre garde le sha de sa
création, et relirait un lock d'avant ce que le précédent a lancé.

**[fait]** Le relevé de `--reconcile` passe son tour sur une application en vol :
il écraserait ce qu'il faut relire pour conclure l'opération.

**[fait]** Un statut d'application illisible interdit le déploiement au lieu de
l'autoriser. La lecture avalait auparavant son erreur et rendait `null`, ce qui
faisait passer l'application pour déployable : le garde-fou se désactivait
silencieusement dès que l'appel échouait, et une tentative a bel et bien été
faite sur une application arrêtée pour cette raison.

**[fait]** Ce qui est écarté avant toute tentative n'arrête plus la vague. Un
manifeste qui se contredit, une branche qui a changé, un statut illisible : ces
rejets concernent une application, pas la cible. L'éclaireur existe pour détecter
une cible mauvaise, non pour laisser une application mal configurée bloquer le
reste du parc à chaque passage.

**[fait]** Une opération interrompue ne l'arrête plus non plus, pour la même
raison. Le type `Outcome` pose depuis toujours qu'une interruption ne dit rien
de la cible, mais l'éclaireur s'arrêtait dessus comme sur un échec : une base
lente sur la première application du manifeste figeait tout le parc, alors que
les bases des suivantes n'ont rien à voir avec elle. L'application suivante
reprend le rôle.

**[fait]** Le rapport d'incident nomme l'application et la raison plutôt que de
compter les échecs. Un décompte oblige à ouvrir les journaux pour savoir lequel.

**[fait]** Une application dont l'état Scalingo n'est pas déployable est laissée
intacte : `stopped` parce qu'elle a été éteinte volontairement et que la
réveiller n'appartient pas au watcher, `crashed` parce qu'un déploiement rendrait
indistinguables l'échec du déploiement et la panne préexistante, `restarting`,
`scaling` et `booting` parce que ce sont des états transitoires sur lesquels on
repassera. Ce n'est pas un échec : pas de quarantaine, pas de code de sortie non
nul, et le rôle d'éclaireur n'est pas consommé.

**[fait]** Le plan lit l'état réel des applications quand un token est
disponible, pour ne pas annoncer des déploiements sur des applications éteintes.
Sans token il fonctionne quand même et le signale.

**[fait]** L'audit affiche l'état de chaque application quand il n'est pas
`running`, et remonte un constat dédié pour celles qui sont arrêtées ou en échec.

**[fait]** Éclaireur : la première application réellement déployée, et non la
première du manifeste. Si les trois premières sont déjà conformes, c'est la
quatrième qui essuie les plâtres.

**[fait]** Un échec sur l'éclaireur arrête la vague. Les applications suivantes
ne sont pas touchées, et leur nombre est annoncé.

**[fait]** Deux éclaireurs interrompus arrêtent aussi la vague. Au-delà, ce
n'est plus une application qui est en cause mais l'accès à Scalingo, et brûler
le délai d'attente de chacune pour le redécouvrir coûterait des heures sous un
verrou que la réconciliation suivante attend.

**[fait]** Un échec ultérieur met l'application en quarantaine et le déroulement
continue.

**[fait]** Distinction entre un rejet et une interruption. Un statut terminal non
réussi rendu par Scalingo met en quarantaine, parce que la cible est en cause.
Une opération qui n'a pas pu aboutir, coupure réseau, erreur d'API, sauvegarde
impossible, attente trop longue, ne met rien en quarantaine et laisse le lock
intact : geler une application sur un 502 passager la bloquerait jusqu'à la
version suivante. Les deux comptent comme un échec pour le code de sortie.

**[fait]** Une entrée de lock sans déploiement réussi ne vaut jamais conformité,
donc un échec initial ne fige pas une application dans un état qu'elle n'a
jamais atteint.

**[fait]** La quarantaine mémorise la cible qui a échoué. Tant que le manifeste
pointe la même cible, l'application est ignorée. Dès que la cible change, elle
repart d'elle-même, sans intervention.

**[fait]** Le récapitulatif ne liste que les quarantaines encore actives sur la
cible courante, pas celles déjà levées par un changement de cible.

**[fait]** Réconciliation périodique (`--reconcile`), demandée à l'heure. GitHub
ne garantit pas ses crons et en saute une partie. Mesuré sur deux parcs du
15 octobre au 19 novembre 2026, hors une période que l'API des runs ne liste
plus, l'écart entre deux déclenchements du cron a une médiane de six à sept
heures, un 90e centile de huit à neuf heures et un maximum de 11 heures. La
cadence déclarée est donc un plancher de demande, pas une promesse de délai.
Elle relève l'état réel de chaque application, signale ce qui a bougé hors du
watcher, met le lock en accord avec le parc, puis laisse l'application converger.
Elle existe parce que Renovate fusionne le manifeste et s'arrête là : il ne
repasse jamais sur une application restée en arrière après un échec.

**[fait]** La fusion d'une modification du manifeste déclenche la
réconciliation tout de suite, au lieu d'attendre le prochain créneau. Le filtre
sur le manifeste évite la boucle : le commit de lock que la réconciliation
produit ne la redéclenche pas.

**[fait]** Battement vers une veille de silence, depuis la 1.7.0. Le secret
`HEARTBEAT_URL` est mappé vers le workflow `reconcile` en 1.x, et passé en input
`heartbeat-url` à l'action `reconcile` depuis la 2.0.0. Les
notifications partent du job de réconciliation. Un job refusé pour facturation
ne démarre plus et ne prévient personne. Après chaque passage planifié dont le
tableau de bord a été publié, `reconcile` envoie un GET à chaque URL du secret.
Le service de veille alerte quand les battements cessent, quelle qu'en soit la
cause : facturation, cron arrêté, workflow cassé, panne de GitHub Actions.

Seule la première tentative d'un passage planifié bat. Un lancement à la main,
ou la relance d'un run planifié vieux de plusieurs jours, masquerait un cron
arrêté, par exemple quand le compte de son auteur est suspendu.

Un battement refusé donne un avertissement sans faire échouer le job. Les
redirections sont suivies jusqu'au service. Un `Retry-After` du service ne
retient pas le job plus de 30 secondes par URL. Seul un code HTTP final en 2xx
compte comme reçu. curl 8.18, celui d'`ubuntu-latest`, sort en succès quand il
renonce à réessayer devant un `Retry-After` plus long que cette borne.

Seul l'hôte de l'URL est affiché, sans identifiants ni requête. Le reste peut
porter le secret du service, et le runner ne masque que la valeur entière du
secret. curl part avec `-g`. Sans lui, il développe `[]` et `{}` en plusieurs
URL et affiche l'URL entière sur un motif invalide. Une URL dont l'hôte n'a pas
une forme valide n'est pas envoyée et donne un avertissement, car l'hôte lu par
l'étape et celui lu par curl n'y sont plus les mêmes. La mise en place de
référence, un check pulse updown.io de 24 heures, est dans le README.

Le battement remplace une sentinelle qui lirait l'état des parcs depuis GitHub.
Logée dans un autre parc, elle demandait un jeton approuvé par chaque
organisation, et une cause commune aux deux parcs l'arrêtait en même temps
qu'eux.
Logée dans le dépôt public de l'outil, elle aurait exposé les parcs dans ses
logs. L'API des runs ne convient pas non plus. Elle a cessé de lister près de
deux semaines de runs d'un parc qui tournait.

**[fait]** La quarantaine survit au relevé, sinon chaque passage la lèverait et
la même cible serait retentée indéfiniment. Elle tombe en revanche si
l'application a atteint la cible entre-temps, quel qu'en soit le moyen.

**[fait]** Atteindre la cible demande un déploiement réussi, et pas seulement le
bon couple version-commit. Sur échec, la variable porte déjà la nouvelle version,
que le moteur ne remet pas, et le déploiement raté a pour `git_ref` le commit de
la cible : le relevé concluait donc que la cible était atteinte, levait la
quarantaine, et la réconciliation suivante retentait la même cible avec une
sauvegarde fraîche, toutes les heures. C'est exactement ce que la quarantaine
existe pour éviter.

**[fait]** Quand le `git_ref` du dernier déploiement n'est pas un commit, ce que
rend un déploiement déclenché depuis le dashboard, le relevé se replie sur le sha
du lock et non sur celui du manifeste. Prendre celui du manifeste fabriquait
l'égalité qui fait conclure que la cible est atteinte.

**[fait]** Le relevé conserve la dernière sauvegarde connue. Il ne la relève pas,
puisqu'elle ne se lit pas sur l'application, et l'écraser par rien faisait perdre
le point de restauration, c'est-à-dire ce dont on a besoin précisément quand une
migration a mal tourné.

**[fait]** Le même verrou de concurrence est partagé entre l'application et la
réconciliation, et aucune des deux n'annule celle qui tourne : elle peut être au
milieu d'une sauvegarde ou d'un déploiement.

**[fait]** Le plan distingue les deux axes plutôt que d'afficher deux couples
version-commit à comparer soi-même : `outil v0.63.15 -> v0.63.16, source master
3f2c1a8 -> 4b7c2f1`. Seul ce qui change est affiché.

**[fait]** Les entrées du lock sans application correspondante dans le manifeste
sont signalées, et `--prune` les retire. Le retrait est une commande à part et
jamais un nettoyage silencieux : supprimer une entrée fait perdre l'historique de
déploiement, la dernière sauvegarde et l'éventuelle quarantaine, et une
application sortie du manifeste le temps d'une investigation reviendrait en
première prise en charge, donc redéployée pour rien.

**[fait]** `--validate`, `--prune` et `--dry-run` n'écrivent que des fichiers
locaux et ne réclament aucun jeton.

**[fait]** Sur une pull request, le plan est publié en commentaire et dans le
résumé du job, application par application. Il tourne sans jeton Scalingo :
une pull request ne doit pas avoir accès à un secret qui déploie.

**[fait]** Code de sortie non nul en cas d'échec, exploitable en intégration
continue.

**[fait]** La réconciliation refait à l'identique le build d'une application
conforme dont le dernier build réussi a plus de sept jours. Ce qu'un build
installe sans que le manifeste le dise n'avance qu'à un nouveau build : le JDK,
dont le buildpack résout la majeure au dernier correctif à chaque build, l'image
de la pile, et un binaire dont le buildpack fixe la version, comme
oauth2-proxy. Un redémarrage relance la même image, ce que le bulletin Scalingo
SSB-2026-006 dit en toutes lettres. Le 2026-11-18, toute application bâtie avant
8 h 40 UTC tournait un JDK `25.0.5.0.3`, déclaré vulnérable par Oracle la
veille, quand un rebuild installait `25.0.5.1`.

**[fait]** La règle ne borne que la queue. Les correctifs de l'outil, fusionnés
seuls, rebuildent d'ordinaire le parc tous les un à trois jours : huit en
quatorze jours sur un parc réel en novembre 2026. Une ligne qui ne reçoit plus
de correctif, elle, ne serait plus jamais rebuildée : la ligne 0.63 est restée
dix-neuf jours sans tag en août 2026, et une ligne en fin de vie n'en reçoit plus
du tout.

**[fait]** La règle ne dépend d'aucune source externe, seulement de la date du
dernier build. Elle couvre donc ce que la veille sait prévoir comme ce qu'elle
ne sait pas, et une source en panne ne l'arrête pas.

**[fait]** Seulement la nuit, entre 0 h et 5 h UTC, sur la plage où la fusion
automatique des correctifs place déjà les déploiements. Sans plage, le rebuild
partirait au premier passage suivant les sept jours. Les passages réels
s'espacent de trois à six heures et demie, et son heure glisserait donc d'une
semaine à l'autre vers la journée. Le moteur ne connaît pas le fuseau du parc :
la plage est fixe, en UTC. Un build qui a l'âge hors de la plage attend, et le
passage le dit. La plage se juge au lancement : un rebuild lancé à 4 h 55 se
conclut après 5 h, au passage qui le relit.

**[fait]** Seulement sous `--reconcile`, au passage ordinaire comme à la reprise
que relance le relais. Avant de lancer, le moteur confirme sur Scalingo que le
build en service, le dernier déploiement réussi, est celui que le lock décrit,
au même commit et à la même version, et que la variable de version n'a pas bougé
depuis. Le lock seul ne le prouve pas : il peut dater d'avant un déploiement fait
hors du watcher. Un build en service que le lock ne connaît pas encore attend le
relevé suivant. Un build dont la version n'est pas attestée n'est pas refait par
âge, et une échéance le dit : c'est le cas de toute application après la montée
vers cette version de l'outil, jusqu'à son prochain déploiement par l'outil, ou
un `--force --app`, qui sauvegarde. Un build dont le `git_ref` n'est pas un sha n'est jamais refait,
et l'application reste conforme. Une application en pause est relevée mais
jamais rebuildée.

**[fait]** Un rebuild passe par la machine à états du déploiement, comme une
montée : opération en vol marquée `rebuild` dans le lock, fenêtre de garde lue
après coup, quarantaine. N'importe quel passage le conclut, la reprise du relais
comprise. Il ne part jamais à côté d'une montée qui attend son éclaireur.

**[fait]** Un rebuild ne tient pas lieu d'éclaireur. Refaire un build à
l'identique ne dit rien d'une version nouvelle : compté comme éclaireur, il
laisserait partir de front derrière lui des montées qu'aucune application n'a
validées. L'application suivante prend le rôle, et le plan ne fait pas d'un
rebuild l'éclaireur de la vague qu'il annonce.

**[fait]** Après un premier rebuild réussi dans un déploiement, les rebuilds
suivants partent jusqu'à trois de front entre eux. La chaîne de build est alors
saine, et la première nuit où tout le parc a l'âge, un par un, un job enchaîné
tiendrait le verrou des heures. Une montée attend toujours son éclaireur, seule.

**[fait]** Sans sauvegarde, et sans toucher à celle que le lock consigne. Même
version de l'outil, même commit : rien ne migre, et une sauvegarde ne
protégerait de rien. Pire, elle remplacerait dans le lock le point de
restauration d'avant la dernière montée, celui dont on a besoin quand une
migration a mal tourné. La variable de version n'est jamais écrite : si elle ne
vaut plus la version du build en service, le rebuild ne part pas.

**[fait]** Sans délai de décantation, et c'est une exception assumée. Chaque
déploiement de l'outil prend déjà l'alias de JDK courant sans aucune
décantation, et le JDK passe d'abord par le robot d'Heroku puis par la fusion
manuelle de Scalingo. La fenêtre de garde s'applique comme à tout déploiement.

**[fait]** Un rebuild raté met l'application en quarantaine, marquée `rebuild`,
et suspend les rebuilds par âge sur tout le parc tant qu'elle y reste. La cause
probable est commune, un JDK ou une tête de buildpack défectueux, et aucun des
deux n'est dans le manifeste. Sans cette suspension, une quarantaine n'arrêtant
pas la vague, chaque application vieillie aurait cassé sur la même cause sans
que rien ne permette de freiner. La suspension se lit dans le lock : elle joue
dès le lancement suivant, dans le même passage comme dans une reprise. Les
rebuilds déjà partis, trois au plus, vont à leur terme.

**[fait]** Un rebuild dont le verdict se perd, borne d'attente dépassée ou
lecture refusée par le proxy, met aussi l'application en quarantaine `rebuild`,
au motif `rebuild sans verdict`. Sans elle, un build raté que personne n'a vu
ferait prendre l'application pour jamais déployée au passage suivant, donc
sauvegardée, et le point de restauration d'avant la dernière montée serait
remplacé. Quand Scalingo conclut le même déploiement en succès, le relevé relit
sa fenêtre de garde après coup et ne lève la quarantaine que si elle n'a rien
vu. Un statut `success` ne dit pas que l'outil tient. La quarantaine est
confirmée sinon.

**[fait]** La suspension ne tombe qu'au premier déploiement réussi de
l'application : par `--rebuild --app` une fois la cause levée, ou par une montée
de version. Un nouvel échec sur cette application, montée ou `--force`, garde la
marque : il ne dit pas que la cause est levée. Une entrée orpheline du lock ou
une application en pause ne suspend rien, aucun déploiement ne venant jamais
lever sa quarantaine. `--rebuild --app` ne lève pas la quarantaine d'une montée
ratée, dont la cible n'est pas le build en service : ce serait monter sans
sauvegarde. Elle se lève par `--force --app`. Le tableau de bord conseille
`--rebuild --app` pour une quarantaine qui suspend les rebuilds. `--force`
sauvegarderait et remplacerait le point de restauration.

**[fait]** `--rebuild --app` refait le build d'une application conforme sans
attendre, sans sauvegarde, par exemple quand le tableau de bord la dit `rebuild
utile`. Il relève d'abord l'application, comme `--reconcile` : sans ce relevé,
un lock en retard sur le réel ferait redescendre la version de l'outil, sans
sauvegarde, sur une base déjà migrée. Il exige `--app`, comme `--force`. Il
passe outre l'âge, la plage horaire et la suspension, puisque c'est une décision
humaine, mais pas la confirmation du build en service. Il est refusé avec
`--force`, qui sauvegarde et redéploie. Sous `--async`, la reprise du relais le
mène à son terme. Il lève une quarantaine de rebuild par la même branche sans sauvegarde,
là où `--force` sauvegarderait et remplacerait le point de restauration. Sur une
application en écart, c'est un déploiement ordinaire. Une application en pause
n'est jamais rebuildée.

---

### Relais et notifiers

**[fait]** Un relais (`relay/relay.ts`) relance la reprise d'un déploiement
asynchrone sans attendre le cron. Chaque application porte un notifier webhook
Scalingo qui poste la fin de ses déploiements et de ses sauvegardes sur
`POST /<RELAY_SECRET>`. Le relais en tire un `workflow_dispatch` du dépôt du
parc, avec l'input `resume`. Vérifié par essai réel le 2026-11-19 : le webhook
part à la fin du déploiement, réussi comme en échec, et à la fin d'une
sauvegarde, manuelle comprise, une seule fois par événement et une fraction de
seconde après la fin côté Scalingo.

**[fait]** Une fin de déploiement réussie n'est relayée qu'après `RELAY_DELAY`
secondes, 150 par défaut, à régler sur la plus grande fenêtre de garde du parc
plus une marge. Relancée plus tôt, la reprise trouverait la fenêtre en cours et
ne conclurait rien. Un échec et une sauvegarde sont relayés aussitôt. Une rafale
donne au plus un dispatch par `RELAY_MIN_INTERVAL` secondes, 60 par défaut, et
aucun ne part avant l'instant demandé par l'évènement qu'il sert.

**[fait]** Par défaut, le groupe de concurrence `scalingo-apply` ne garde qu'un
passage en attente : un nouveau run annule celui qui attendait. Un dispatch de
reprise annulerait ainsi un passage ordinaire en attente, seul à pouvoir ouvrir
un déploiement. Le verrou `scalingo-apply` pose donc `queue: max` au niveau du
job qui le déclare, chez l'appelant du parc, et `validate` refuse un appelant
qui l'omet. Jusqu'à cent passages attendent leur tour, aucun n'est remplacé. En
défense, le
relais liste aussi les runs en attente du dépôt avant chaque dispatch et
s'abstient si l'un d'eux vient d'un workflow du groupe (`RELAY_GROUP_WORKFLOWS`,
par défaut `RELAY_WORKFLOW` et `apply.yml`). Ce run fera avancer tout ce qui est
en vol. Si la liste est illisible, le dispatch part quand même : un run de trop
coûte moins qu'un ping perdu. Le verrou étant posé au niveau du job, GitHub
n'affiche peut-être pas un tel run comme `pending` : c'est `queue: max` qui
garantit qu'aucun passage n'est perdu.

**[fait]** Les sauvegardes périodiques de Scalingo (`backup_method` à `periodic`)
sont ignorées par défaut. Chaque application en produit une par nuit, et chacune
coûterait un run inutile. `RELAY_PERIODIC_BACKUPS=relay` les relaie quand même.
Si le moteur s'est rattaché à une sauvegarde périodique en cours, cas rare, la
reprise attend alors le cron.

**[fait]** Un dispatch en échec après ses trois essais courts (erreur réseau, 5xx
ou 429) est reprogrammé dans le même plan, avec le même écart minimal et le même
regroupement. L'attente est de 30 s, puis double à chaque échec, plafonnée à
10 min, jusqu'à 30 min après le premier échec. Un en-tête `Retry-After` fixe
l'attente minimale. Les autres 4xx sont définitifs.

**[fait]** À l'arrêt, le relais ferme son serveur et attend jusqu'à 2 s les
requêtes en cours avant de compter ce qui reste dû. Un dispatch encore prévu part
alors immédiatement. Un événement reçu pendant l'arrêt en déclenche un aussitôt,
au lieu d'être planifié puis perdu. L'arrêt tient en 27 s, sous les 30 s que
Scalingo laisse avant SIGKILL.

**[fait]** `/healthz` rend 503 avec le seul code HTTP de GitHub, jamais son
message, quand le dernier dispatch a pris 401, 403, 404 ou 422 : jeton expiré ou
sans droit, workflow introuvable, input `resume` non déclaré. Il rend 200 sinon.

**[fait]** Le relais ne croit jamais un ping : il ne fait que réveiller le parc,
qui relit tout sur Scalingo. L'URL d'un notifier est probablement lisible par
un collaborateur de l'application, puisque l'activité porte la configuration
des notifiers. Une URL qui fuit permet donc au pire de consommer des minutes de
CI, un run par `RELAY_MIN_INTERVAL` : le secret se change en régénérant les
notifiers.

**[fait]** Le relais n'a aucune dépendance et aucun accès à Scalingo. Il se
déploie par défaut comme application Scalingo dans le compte du parc, depuis ce
dépôt avec `PROJECT_DIR=relay`, ou ailleurs avec `relay/compose.yaml`, derrière
un proxy TLS : le secret passe dans le chemin, et la commande des notifiers
refuse une adresse en http. Son jeton
GitHub, un fine-grained PAT limité au dépôt du parc, n'a besoin que de la
permission Actions en écriture : il déclenche des runs, il ne pousse pas de
code, contrairement à `repository_dispatch` qui exigerait Contents en écriture.
Son journal ne porte ni le secret, ni le jeton, ni rien du corps reçu hors le
type, le statut et l'application.

**[fait]** `node src/notifiers.ts` pose sur chaque application du manifeste qui
n'est pas en pause un notifier Scalingo nommé `scalingo-watcher`, sur la
plateforme webhook et les seuls événements `app_deployed`,
`database_backup_succeeded` et `database_backup_failed`. La commande se lance en
local par un administrateur, jamais en CI : les blobs du proxy ne gagnent aucun
droit d'écriture. Elle lit `SCALINGO_API_TOKEN` et `RELAY_URL` dans
l'environnement, jamais en argument, puisque l'adresse du relais porte son
secret. Elle exige une adresse de la forme `https://<relais>/<RELAY_SECRET>` : un
seul segment de chemin d'au moins 32 caractères pris dans `[A-Za-z0-9._~-]`,
sans identifiants, paramètre de requête ni fragment. Elle refuse toute autre
adresse sans la citer et n'en affiche que l'hôte. Une erreur de Scalingo qui
reprend l'adresse est masquée avant d'être tronquée. Elle crée,
modifie champ par champ ou laisse en l'état, ne touche jamais les autres
notifiers de l'application, écarte en le disant une application dont le compte
n'est pas propriétaire, et accepte `--dry-run`, `--app` et `--remove`.

**[fait]** Seul un notifier webhook nommé `scalingo-watcher` est celui du watcher.
Un notifier de ce nom sur une autre plateforme met l'application en échec sans
aucune écriture : la sortie donne son id et la commande pour le retirer ou le
renommer à la main. `--remove` le laisse en place et le signale. Deux notifiers
webhook de ce nom mettent l'application en échec, avec leurs ids et
`scalingo --region <région> --app <app> notifiers-remove <id>`. Après chaque
création ou modification, la commande relit le notifier rendu par Scalingo et
compte tout écart restant comme un échec.

**[fait]** Mise en route sur un parc, à partir de la v2, dans cet ordre :
déployer le relais et poser ses variables, poser les notifiers avec l'URL du
relais, puis adapter l'appelant de `actions/reconcile` repris du starter. Son
`workflow_dispatch` déclare un input booléen `resume`, que le relais pose à
`true`. Son job ajoute `queue: max` au verrou `scalingo-apply`, et passe à
l'action `async: "true"` et `resume` tel qu'il arrive. Sans relais, ne pas
activer `async` : le cron seul ferait durer un déploiement des jours.

```yaml
on:
  workflow_dispatch:
    inputs:
      resume:
        description: Reprise d'un deploiement en cours, posee par le relais
        type: boolean
        default: false
  # cron et push sur le manifeste comme dans le starter
jobs:
  reconcile:
    runs-on: ubuntu-latest
    environment: production
    concurrency:
      group: scalingo-apply
      cancel-in-progress: false
      queue: max
    steps:
      - uses: incubateur-ademe/scalingo-watcher/actions/reconcile@v2
        with:
          dry-run: "false"
          async: "true"
          resume: ${{ inputs.resume == true }}
          # secrets passes comme dans le starter
```

## 6. Sécurité

**[fait]** L'audit applique une liste blanche stricte à la lecture des variables.
L'API renvoie tout l'environnement en clair, secrets compris ; seuls
`BUILDPACK_URL` et les clés `*_VERSION` sont conservés en mémoire et dans la
sortie JSON.

**[fait]** Aucune clé SSH nulle part.

**[fait]** Accès par un proxy fine-grained, au choix. Le dépôt ne détient alors
pas de jeton Scalingo mais une clé, et chaque blob borne ce qu'elle autorise à une
méthode et un chemin. Une clé qui fuite permet de lire les applications du
manifeste et, sur celles qui ne sont pas en pause, de poser une variable de
version, de déployer, de sauvegarder une base et de la monter d'une version :
aucun `DELETE`, aucune création d'application, aucun changement de stack, aucun
scale, aucun redémarrage.

**[fait]** Les blobs d'API nomment chaque application du manifeste au lieu d'un
joker. Chez FGP, `*` couvre aussi les `/` : l'ancien `POST:/v1/apps/*/deployments`
laissait la clé déployer et réécrire les variables de n'importe quelle
application visible du compte. Chaque blob de région ne porte plus que deux
lectures globales, la liste des applications et celle des stacks, puis les routes
lues par le moteur pour chaque application de la région. L'écriture
(déploiement, variables) n'est ouverte qu'aux applications sans `paused: true`,
et le blob de base d'une application en pause est en lecture seule, sans
sauvegarde ni montée de version. Ajouter une application ou lever une pause
demande donc de régénérer `fgp.json`. Un appel que le proxy refuse faute de scope
(`403 scope_denied`, `X-FGP-Source: proxy`) le dit dans l'erreur, au lieu d'un
`403` muet. Un `fgp.json` généré avant reste lisible et fonctionne tel quel, avec
ses jokers, jusqu'à sa régénération.

**[fait]** Derrière le proxy, l'audit et `init` ne voient plus que les
applications du manifeste. Les autres applications de la région sont refusées
par le proxy et comptées à part, sans erreur. Une application du manifeste
refusée reste une erreur de collecte, puisque c'est `fgp.json` qui est en retard.
Relever tout le compte demande `SCALINGO_API_TOKEN`.

**[fait]** Le renouvellement des jetons est délégué au proxy, y compris le jeton
d'addon des sauvegardes qui ne vit qu'une heure et que le watcher ne voit plus
jamais. En mode direct, le jeton porteur est ré-échangé au-delà de cinquante
minutes, avant l'échéance plutôt qu'en réaction à un refus.

**[fait]** Les blobs sont versionnés dans `fgp.json`, ce qui rend la
configuration lisible et revue comme le reste. Ils ne sont exploitables qu'avec
la clé, qui vit en secret d'Actions.

**[fait]** Les trois chemins d'écriture sont éprouvés par le proxy : sauvegarde
de la base par un blob `scalingo-addon`, déploiement, et écriture de variable.
En mode proxy, les workflows ne détiennent que la clé, dont chaque blob borne
l'usage.

**[fait]** Le mode direct par `SCALINGO_API_TOKEN` reste disponible, en local
comme dans les workflows, avec tout le pouvoir du compte.

**[fait]** Un appel dirigé vers le proxy sans sa clé est refusé avant d'atteindre
le réseau, en nommant la cause. Deux appels du relevé étaient restés sur le
chemin direct et repartaient avec un `Authorization: Bearer` que le proxy
ignore : le `401 missing_key` renvoyé ne désignait pas le coupable, et la
réconciliation planifiée échouait sans qu'on sache pourquoi.

**[fait]** Les jetons d'addon pour les sauvegardes sont obtenus à la demande et
ne sont jamais consignés.

**[fait]** Les secrets, `PUSH_TOKEN` compris, vivent dans un environment GitHub
et non dans le dépôt. Seuls les jobs du parc qui déclarent cet environment
peuvent les lire, et sa politique de branches le réserve à `main` (checklist du
template). La validation, qui tourne sur les pull requests, n'a accès ni à la
clé du proxy ni au webhook, pas plus qu'une branche qui ajouterait un job
déclarant l'environment. Sans politique de branches, toute branche du dépôt
pouvait les lire.

**[fait]** L'outil est celui du sha exact de l'action appelée, téléchargé par le
runner avec elle, sans identifiants. Côté consommateur, l'épinglage par sha et
l'absence de fusion automatique des mises à jour de l'outil limitent l'effet
d'un tag malveillant, qui s'exécuterait avec les secrets d'accès à Scalingo.
La pull request est proposée sans délai de décantation : c'est sa relecture
avant fusion qui fait barrage, pas le temps écoulé depuis la release.

**[à faire]** Approbation humaine avant les montées fonctionnelles. L'environment
la rend possible en une case à cocher, mais l'imposer telle quelle bloquerait
aussi les correctifs et la réconciliation, qu'on a précisément voulus autonomes.
Il faudrait d'abord séparer les deux chemins de déploiement.

---

## 6bis. Tests

**[fait]** Les constats de l'audit vivent dans une table unique qui porte à la
fois leur ordre d'affichage et leur libellé, et dont le type dérive. Ils étaient
auparavant déclarés à trois endroits : un constat ajouté au type mais oublié dans
l'ordre était collecté puis jamais affiché, ce qui est arrivé sans que rien ne le
signale.

**[fait]** Une suite de tests hors ligne, lancée par la CI de l'outil. Elle tourne
sur le parc fictif de `test/fixtures/` et ne lit aucune donnée d'un parc réel.
Chaque test correspond à une panne réellement survenue ou à un invariant du
moteur : un constat émis sous un nom absent de la table, un manifeste généré par
`init` que les expressions de Renovate ne liraient pas, un lock d'une version
inconnue.

**[fait]** Les contrôles des données d'un parc relèvent de `--validate`, lancé
sur chaque pull request du consommateur : une annotation Renovate désignant un
autre dépôt que le champ `repo`, une annotation absente, une entrée de lock sans
application correspondante.

**[fait]** Le relevé des avis amont est couvert par ses cas réels : le `x`
littéral de l'édition, une plage illisible, une plage illisible que le correctif
annoncé tranche, une faille sans correctif atteignable, un correctif qui sort de
la ligne d'édition, un correctif rattrapé par un avis plus récent. Chaque forme
de plage éprouvée a réellement été publiée par Metabase.

**[fait]** La veille de fin de vie est couverte par ses cas limites, contre les
lignes réelles de Metabase au 2026-11-04 : une ligne morte, une ligne plus récente
mais hors support long, une ligne qui est le dernier support long, un support long
plus récent déjà mort, une édition jugée contre l'autre, une ligne sans date
annoncée, une date illisible, une borne qui n'est pas une date du tout, le seuil
au jour près, et un outil hors de la table qui n'est pas interrogé.

**[fait]** Ses cas de journal sont testés à part de ses cas de verdict. Un verdict
juste dont le passage ne dit rien est le défaut qui a échappé au premier jet :
les tests vérifiaient qu'une ligne sans date rendait un verdict non daté, jamais
que le passage le disait, et il la comptait parmi les lignes saines.

**[fait]** Le fetch simulé sait faire échouer la source de fin de vie, par
`EOL_OUTAGE=1`, comme il sait déjà faire échouer la liste des addons. Sans ce
levier la branche de source illisible n'était pas atteignable par un test, et son
défaut d'échéance n'aurait pas pu être couvert.

**[fait]** Un test qui passe aussi bien avec le défaut qu'avec sa correction ne
protège rien. Le cas du rapprochement numérique en portait un : une version courte
face à une ligne longue ne trompe ni la lecture en chiffres ni la lecture en
chaîne, et son commentaire énonçait le danger à l'envers. Le risque est la ligne
courte, `0.6` préfixant la chaîne `0.65.3`, et c'est ce sens que le test exerce.

**[fait]** Chacun des tests de cette veille a été vérifié en cassant ce qu'il
protège : la validation du calendrier, l'échéance sur source illisible, l'écart des
lignes de support long qui régressent, l'arrondi du seuil, la distinction des
raisons d'un verdict absent, le sens du rapprochement numérique, et la fin de la
ligne en service dans le constat.

**[fait]** Le battement est exercé par le script même de son étape, contre un
serveur local : l'URL atteinte entière, identifiants, chemin et requête jamais
affichés, plusieurs URL séparées par des blancs ou des fins de ligne Windows, le
secret absent, un refus qui avertit sans faire échouer le job, une redirection
suivie, un `Retry-After` d'une heure, des crochets et des accolades envoyés
tels quels, des URL mal formées non envoyées. Un faux curl qui sort en 0, comme
curl 8.18, rejoue un 204, un 503, un 429, un 301 et un 000 : seul le 204 est
reçu, quelle que soit la version de curl du poste. Son câblage est vérifié sur
le YAML, et sa condition comparée à l'identique. La condition et les gardes du
script (hôte seul, identifiants, refus sans échec, redirection, `Retry-After`,
code 2xx, `-g`, forme de l'hôte, fins de ligne Windows) ont chacune été cassées
pour vérifier que la suite échoue.

**[fait]** Les tests ont été vérifiés en cassant volontairement chacun des
invariants, pour s'assurer qu'ils échouent quand ils le doivent.

**[fait]** La CI lance aussi le typecheck et un plan complet sur le parc de test,
sans aucun secret. Node exécute le TypeScript en retirant les annotations sans
les vérifier : sans typecheck, une lecture de champ inexistant n'apparaît qu'à
l'exécution. Elle valide enfin les presets de `renovate/` par
`renovate-config-validator` : Renovate ne les lit que chez les parcs, où une clé
invalide ne se voit qu'à son passage suivant.

## 7. Limites connues

**Épingler le SHA du dépôt applicatif ne fige pas les buildpacks.** Les lignes du
`.buildpacks` n'ont pas de référence, donc chaque build reclone leur HEAD. Deux
déploiements du même SHA à plusieurs mois d'écart peuvent produire des builds
différents. Les SHA de buildpacks sont relevés dans le lock à titre
d'observation, pas de contrôle. Pour les figer, il faut un dépôt applicatif dont
le `.buildpacks` porte des références : c'est un choix de dépôt, pas une option
du watcher.

**La plage des rebuilds par âge est fixe, de 0 h à 5 h UTC.** Elle tombe la nuit
en Europe et ne se règle pas par parc. Un parc d'un autre fuseau verrait ses
rebuilds en journée.

**Un buildpack chargé par une URL sans `.git` cache sa référence.**
multi-buildpack télécharge alors l'archive de la référence sans l'écrire au
journal, et rien ne dit si le buildpack était épinglé. Le JDK qu'il installe est
relevé, sans prévision.

**Le JDK n'est prévu que pour `Scalingo/buildpack-jvm-common` chargé
directement.** Les buildpacks gradle, maven et scala installent le même JDK
avec la même ligne de journal, mais par une archive de jvm-common qu'ils
téléchargent eux-mêmes, et qui peut avoir son propre retard : leur JDK est relevé
et dit « buildpack non suivi ». Une application sans `system.properties` n'a pas
de prévision non plus : elle reçoit le défaut du buildpack, que seul son code
dit et qui change d'une version à l'autre.

**Un retard de patch n'est pas une faille prouvée.** Une version plus récente
chez Azul peut n'être qu'une reconstruction. Le signal est retenu parce que la
correspondance précise entre une version et des CVE n'existe nulle part à temps
(section 8), et qu'un faux signal ne coûte qu'un rebuild. À l'inverse, les CVE
du magasin de confiance Java ne se corrigent pas par le JDK : le buildpack
remplace le `cacerts` du JDK par celui de la pile, et c'est l'image de pile qui
les porte. Les deux CVE eMudhra d'octobre 2026 l'ont été par `scalingo-22` v20.

**Les failles que l'amont de l'outil corrige sans avis restent invisibles.**
Metabase publie un avis pour une dépendance quand il la juge exploitable, et
corrige les autres sans rien publier : jackson-databind pour une CVE critique
jugée non exposée, Jetty. Aucune source ne relie ces CVE à une version de
Metabase, et le watcher ne lit pas le contenu du jar.

**Le retour arrière ne défait pas une migration de base.** Une montée de version
de Metabase migre le schéma de la base applicative. Redéployer l'ancienne version
donne un binaire ancien face à un schéma récent. Le retour arrière réel passe par
la restauration de la sauvegarde, ou par la commande `migrate down` exécutée avec
le binaire de la version supérieure.

**Aucune sonde HTTP après déploiement.** Interroger l'application elle-même ne
fonctionnerait pas partout : derrière un oauth2-proxy, c'est le wrapper qui prend
`$PORT`, donc sa disponibilité ne dit plus rien de l'outil déployé, et son
authentification arrête la sonde avant l'outil. La vérification reste donc
extérieure à l'application : le statut du déploiement, puis la fenêtre de
garde, appliquée d'office.

**Les journaux applicatifs ne sont pas lus.** Y chercher un marqueur de fin
d'initialisation serait le signal le plus direct, c'est même ainsi que le succès
a été établi à la main le 2026-10-30. Trois raisons de ne pas le faire. Leur URL
vit sur un autre hôte que l'API, hors de portée d'un blob du proxy, et elle porte
son jeton en clair, ce qui défait la promesse du mode proxy. La plateforme jette
des lignes au-delà de son débit d'ingestion, donc un marqueur absent serait
indiscernable d'un échec. Et le marqueur appartient à l'outil, là où le moteur
n'en connaît aucun.

**La fenêtre de garde ne prouve pas le démarrage.** Elle constate qu'aucun
redémarrage en erreur n'est survenu dans le temps déclaré. Trois choses lui
échappent. Une migration plus longue que la fenêtre, qui échoue après coup sans
que rien ne le dise au passage : la fenêtre se compte sur la migration la plus
longue observée, pas sur la plus courante. Un démarrage bloqué sans crash, un
verrou de migration ou une requête qui pend, qui ne produit aucun événement et
laisse l'application `running`. Et rien n'est rejoué au passage suivant : le lock
porte un déploiement réussi, donc la cible est tenue pour atteinte.

**Deux des trois événements surveillés ne sont pas documentés.** La page des
événements de l'API ne décrit que `restart`, dont une raison possible est
`unexpected_failure`. Les types `crash` et `repeated_crash` apparaissent dans le
client Go de Scalingo et dans ses notifications, pas dans cette page. Ils sont
surveillés par précaution : s'ils n'existaient pas sous ce nom, la fenêtre
retomberait sur le seul `restart` et sur l'état des conteneurs, et jamais sur un
refus à tort.

**La fenêtre se paie en temps de passage, sauf en `--async`.** En passage
enchaîné, l'éclaireur est déployé seul, donc sa fenêtre s'ajoute entière, puis
une fenêtre par vague de trois. Six applications à rattraper avec une fenêtre de
dix minutes coûtent une demi-heure de job, sous un verrou que la réconciliation
suivante attend sans annuler celle qui tourne. En `--async`, la fenêtre ne coûte
rien au job, seulement du délai entre deux passages.

**Sans relais, l'asynchrone est lent.** Le cron horaire, exécuté en pratique
toutes les trois à six heures, fait alors avancer chaque étape. Un déploiement
de douze applications demande une dizaine de passages, soit un à trois jours. Le
parc reste correct, il devient lent : `async` n'est donc pas le défaut.

**L'état des conteneurs est celui du moment où le passage conclut.** Relu des
heures plus tard, faute de ping, il peut porter une panne postérieure à la
fenêtre, attribuée alors au déploiement. Les événements, eux, ne comptent que
dans la fenêtre et le délai de démarrage qui la suit.

**Les montées de base attendent encore sur place.** `applyDatabases` n'est pas
passé à l'asynchrone : une montée de base reste attendue jusqu'à trente minutes
par le passage ordinaire qui la lance. Elles sont rares et décidées en pull
request.

**Un déploiement fait hors du watcher est cru sur la parole de Scalingo.** La
fenêtre de garde ne tourne que sur les déploiements du moteur. Le relevé, lui, ne
rejoue aucune fenêtre : un redéploiement déclenché depuis le dashboard suffit
donc à lever une quarantaine, même si l'outil est à terre derrière son port qui
répond.

**Personne n'expose la version du binaire en service.** La variable dit la
version du prochain build. Le relevé ne la reprend que si un déploiement a suivi
celui que le lock connaît : une montée dont la variable est posée et dont le
déploiement n'est jamais parti passait sinon pour faite. Une variable changée sans
build compte comme dérive, avec une échéance qui avertit qu'un build fait hors de
l'outil construirait cette version sans sauvegarde. Un déploiement fait hors du
watcher, lui, est cru sur la variable lue au relevé. Si cette variable a encore
bougé entre ce build et le relevé, sans nouveau build, un rebuild par âge
construirait la nouvelle version sans sauvegarde. Il faut pour cela un déploiement hors du
watcher puis une édition de variable sans build, sur une application gérée.

**Après un échec de montée, le retour arrière demande `--force`.** Si l'échec a
été suivi d'un redéploiement réussi de la même cible, hors du watcher, le lock la
porte avec un déploiement réussi et le contrôle de descente refuse de revenir en
arrière. C'est cohérent avec la limite précédente sur les migrations : un retour
arrière réel passe par la restauration de la sauvegarde, et `--force --app` le
dit.

**Un refus ne change pas le code de sortie.** Comme les deux autres contrôles de
référence, une descente refusée sort en 0 : elle est portée par le rapport
d'incident et par le marqueur du tableau de bord, pas par l'intégration continue.

**L'arbitrage du lock prend le fichier entier.** Il garde le relevé le plus
récent, pas la réunion des deux. Deux passages qui auraient touché des
applications différentes dans la même fenêtre perdent donc les entrées du plus
ancien. La réconciliation suivante les relève, puisqu'elle lit le parc réel et
non le lock.

**`--adopt` oublie la quarantaine.** L'amorçage réécrit chaque entrée depuis
l'état réel, quarantaine comprise, et ne le signale pas. C'est un ré-étalonnage
demandé à la main, mais lancé sur un parc où une application est gelée, il la
remet en piste au passage suivant.

**Le tableau de bord n'a pas d'état pour un déploiement non abouti.** Il écrit
`conforme` dès que le couple version-commit du lock correspond au manifeste et
qu'aucune quarantaine ne traîne. Une application dont le dernier déploiement a
échoué hors du watcher s'y lit donc conforme, là où la quarantaine aurait pris
le dessus si l'échec était passé par le moteur.

**Renovate ne relance jamais une application en quarantaine.** Il lit le
manifeste, pas le lock. Une fois la pull request fusionnée, le sujet est clos
pour lui, même si une application est restée en arrière.

**OSV est inutilisable pour Metabase.** La base ne le connaît pas comme paquet et
fait de la correspondance approximative de nom : une requête sur `metabase` en
version `0.47.3` remonte des vulnérabilités d'`airbyte-server`. Les sources
exploitables sont les avis de sécurité publiés par l'éditeur sur son dépôt
GitHub, et le NVD par CPE.

**La correspondance de version dans les avis de sécurité est délicate.** Metabase
mélange les formats dans ses plages (`>= x.58.0`, `<= 1.48.6`, `<55.13`,
`1.47.X`) et double la ligne d'édition. Un rapprochement naïf produit des faux
positifs dans les deux sens.

**Les buildpacks Scalingo n'ont aucune étiquette de version.** Ni `git tag`, ni
release. Il n'existe donc pas d'ordre entre deux états d'un buildpack, seulement
« différent » et « plus récent ».

**Le mapping vers les releases amont doit être déclaré.** Rien dans un buildpack
ne dit de façon standard où l'outil publie ses versions. C'est la seule
information non dérivable : elle vit dans les modules d'outil du moteur, dans
`tool.upstream`, et dans les annotations du manifeste.

**Deux hôtes d'API distincts.** Les sauvegardes et les bases passent par
`db-api.<region>.scalingo.com`, séparé de `api.<region>.scalingo.com`.

**GitHub coupe les crons d'un dépôt public sans activité depuis 60 jours.** Un
parc stable dont le lock ne bouge plus et sans pull request Renovate perd sa
réconciliation planifiée sans prévenir. Un lancement manuel ou toute activité
sur le dépôt la rétablit. Avec une veille de silence, l'arrêt est signalé au
bout de sa période.

**Le battement dit qu'un parc a été regardé, pas qu'il va bien.** L'état reste
au tableau de bord et dans ses notifications. Sans service de veille configuré,
rien ne surveille le silence. Un service de veille en panne, ou un canal
d'alerte mort, n'alerte pas non plus. Un parc ne bat qu'à partir de la 1.7.0,
avec le secret `HEARTBEAT_URL` transmis par l'appelant de `reconcile`.

**Actions de l'outil sur GitHub Enterprise Server.** Un GHES n'atteint une
action de github.com que si GitHub Connect y autorise les actions publiques.

---

## 8. Non implémenté

**[fait]** Croisement avec les failles activement exploitées. Les versions en
service sont confrontées au catalogue KEV de la CISA, croisé avec les plages de
versions affectées publiées par le NVD. Les deux sources sont publiques et sans
authentification.

**[fait]** Seul le KEV est consulté, et non l'ensemble des CVE du produit. Une
faille théorique ne justifie pas de court-circuiter le délai de décantation, une
faille exploitée dans la nature si. Deux entrées concernent Metabase là où le
produit en compte des centaines : le signal reste rare, donc il veut dire quelque
chose quand il se déclenche.

**[fait]** Une faille exploitée passe en tête du rapport mais ne fait pas échouer
l'exécution. Il n'existe pas toujours de version corrigée le jour où on
l'apprend, et un parc rouge en permanence cesse d'être lu.

**[fait]** Une version glissante (`v0.63.x`) n'est confrontée ni aux failles
exploitées ni aux avis de l'amont. Elle ne désigne pas la version servie, et lue
comme `0.63.0` elle tomberait dans toute plage ouverte en début de ligne. Seule
une version épinglée déclenche une alerte.

**[fait]** Relevé des avis de sécurité du dépôt amont. Les versions en service
sont confrontées aux avis que publie le dépôt d'où sort l'outil
(`GET /repos/{owner}/{repo}/security-advisories`). C'est la seule source qui
porte l'information pour un outil hors écosystème de paquets, et le relevé est
générique par construction : l'amont est déjà déclaré pour chaque outil, par son
module sous `src/tools` ou par `tool.upstream`.

**[fait]** Renovate ne peut pas tenir ce rôle, pour la raison exacte qui lui
interdit de suivre les versions de bases Scalingo. Un outil qu'un buildpack
installe depuis une variable d'environnement n'est une dépendance d'aucun
écosystème de paquets. Une alerte Dependabot exige un avis revu, rattaché à l'un
des écosystèmes supportés, et une dépendance visible dans le graphe de
dépendances : `manifest.yaml` n'est pas un manifeste reconnu. Les alertes OSV de
Renovate ne couvrent qu'une dizaine de datasources de paquets. Le preset `base`
annonçait donc depuis le départ une veille que la plateforme ne peut pas produire
sur cet axe : son `osvVulnerabilityAlerts` a été retiré et la description de son
`vulnerabilityAlerts` corrigée, ce bloc ne valant que pour ce que la plateforme
sait voir, les actions appelées et les presets.

**[fait]** Ni le CVE ni le score CVSS ne servent de clé. Sur les 45 avis du dépôt
Metabase au 2026-10-30, 17 n'ont aucun CVE et 29 aucun score. Le plus récent,
GHSA-v44v-x8x4-mvcw, critique, n'a ni l'un ni l'autre et est absent de la base
globale GitHub comme d'OSV. Seules les plages `vulnerable_version_range` et
`patched_versions` de l'avis sont lues.

**[fait]** L'édition écrite en `x` littéral est substituée par celle de la
version jugée. Les plages de Metabase s'écrivent `>= x.64.0, < x.64.3.4` pour
couvrir d'un seul avis la ligne OSS et la ligne Enterprise. Ce n'est pas du
semver : sans cette substitution aucune plage ne correspond jamais et tout le
parc passe pour indemne. Elle maintient de surcroît la comparaison dans la ligne
de la version jugée, les deux éditions n'étant jamais comparables entre elles.

**[fait]** Une plage dont la forme n'est pas celle qu'on sait lire ne vaut ni
affectation ni innocence : elle est tranchée par le correctif que l'avis annonce
lui-même. Au-delà du plus haut correctif qu'il nomme dans la ligne, la faille y
est corrigée quelle que soit la forme de ses plages ; en dessous, l'avis est
signalé comme non concluant plutôt que tenu pour indemne. L'amont en écrit
beaucoup et de plusieurs sortes : des disjonctions de lignes
`<x.44.5,<x.43.7,<x.42.6`, des bornes basses sans opérateur `1.55.0, < 1.55.23`,
de la prose `All enterprise versions < 1.59.x`. Sur les 104 plages des 45 avis du
dépôt Metabase, 30 ne se lisent pas. Le premier jet les signalait toutes, à
chaque passage, sur un parc dont aucune version n'était affectée : l'alerte
permanente qu'on apprend à ignorer. Deux règles les ramènent à zéro sur la ligne
`0.x`, le correctif annoncé en écartant 18 et la règle de ligne ci-dessous les 12
autres. Il en reste 6 sur la ligne `1.x`, qu'aucune des deux ne tranche.

**[fait]** Une disjonction de bornes hautes, `< x.58.42, < x.64.8, < x.65.6`, se
lit par la borne de la ligne mineure de la version jugée : chaque borne ne vaut
que pour sa ligne. La première version corrigée est le correctif annoncé dans
cette ligne, à défaut la borne exclue elle-même. Une ligne que l'avis ne nomme
pas reste non concluante, car elle peut être abandonnée et affectée sans
correctif. Le `x` collé au chiffre (`x64.8`) se lit comme `x.64.8`. Avant cette
règle, l'avis GHSA-69v7-pwxv-xxr3 du 19 novembre 2026 était illisible pour
toute la ligne 0.64, et cachait ses versions antérieures à 0.64.8, affectées.

**[fait]** Les bornes hautes seules portées par des entrées distinctes se lisent
de la même façon. n8n publie une entrée par ligne maintenue, `< 2.50.9`,
`< 3.5.6` et `< 3.6.1` pour GHSA-892g-7hjg-m9qv. Quand l'avis borne la ligne
mineure de la version jugée, seule cette borne vaut ; quand il ne borne que sa
majeure, seules les bornes de la majeure valent. Sans cette règle, `< 3.6.1`
couvrait une 3.5.7 déjà corrigée, et `< 3.4.0` une 2.50 publiée après le
correctif de sa majeure : la dernière 2.50 relevait 18 avis sur 100, à tort. Sans
borne de sa majeure, rien n'est écarté, pour la raison donnée plus haut.

**[fait]** Une release nommée autrement que sa version se lit par le préfixe que
déclare le module de l'outil. n8n publie `n8n@2.50.12`, à côté de tags glissants
`stable`, `beta` ou `v2` qui ne sont pas des versions et sont écartés. Le
manifeste porte la version sans préfixe, celle que lit le buildpack, et le lien
vers la release le remet. Ses prereleases portant un numéro ordinaire, init écrit
pour n8n l'annotation `datasource=github-releases`, la seule qui permette à
Renovate de les reconnaître.

**[fait]** Un avis qui ne nomme aucune version de la ligne en service ne la
concerne pas. Les avis qui portent sur les deux éditions s'écrivent en `x`
littéral : un avis dont tous les numéros sont d'une autre édition est un avis de
cette autre édition. Limite connue, quelques vieux avis écrivent leurs numéros
sans édition, `<55.13` pour `<0.55.13`, et passent ainsi pour étrangers à la
ligne ; ils portent sur des versions corrigées depuis des années.

**[fait]** Une application en pause n'entre jamais dans ce qui demande une
intervention, son correctif fût-il atteignable. Rien n'y est déployé et
`--propose-security` l'écarte : le tableau de bord désignerait une pull request
qui ne sera jamais ouverte, et le marqueur d'état resterait levé sur une faille
que rien dans le watcher ne peut refermer. Elle reste constatée au tableau, son
correctif nommé et dit non proposé, comme la montée de base d'une application en
pause.

**[fait]** Une application est désignée dans le manifeste par sa région et son
nom, y compris par les deux propositions quand elles l'éditent. Le nom seul ne
suffit pas et rien n'en garantit l'unicité : `init` écrit une entrée par région
et par application sans dédoublonner les noms, le schéma ne contraint pas
l'unicité et `--validate` ne la vérifie pas. Sur le nom seul, deux instances
homonymes dans deux régions rendaient le même rang dans le document : la seconde
était écartée sur un message faux, « version introuvable dans le manifeste », sa
montée n'était jamais proposée et le passage sortait en succès.

**[fait]** Un appel réseau par couple dépôt amont et version en service, et non
par application : sept instances du même outil à la même version donneraient sept
fois la même requête. Le verdict se rend en revanche par application, contre le
lock : le parc n'est pas homogène, six instances en v0.64.4.2 et une en v0.63.16
sont deux situations de sécurité distinctes.

**[fait]** Le correctif retenu est la version la plus basse de la ligne en
service qu'aucun avis ne couvre, et non la borne haute de la plage : les deux
diffèrent régulièrement, `>= x.58.0, < x.58.23` est corrigée en `x.58.24`. Il est
confronté à tous les avis et pas seulement à ceux qui couvrent la version en
service, sinon une faille apparue après elle rattraperait la version visée et la
pull request proposerait une montée vers un état encore vulnérable.

**[fait]** Une faille sans correctif atteignable dans sa ligne est constatée au
tableau de bord et n'y demande pas d'intervention. Il n'existe pas toujours de
version corrigée le jour où on l'apprend, et la réclamer à chaque passage en
ferait là encore une alerte permanente, exactement le travers de la montée de
base volontairement retenue. Monter d'édition n'est pas un correctif mais une
montée fonctionnelle, qui ne se décide pas sous la pression d'un avis.

**[fait]** La décision de monter passe par une pull request, `--propose-security`,
second et dernier endroit du projet où le watcher en ouvre une. Elle juge la
version du manifeste et non celle du lock : le manifeste est l'intention, et
c'est la seule chose que cette commande édite. Le constat du tableau de bord,
lui, juge bien ce qui tourne.

**[fait]** `--propose-security` n'a besoin d'aucun accès à Scalingo, les avis de
l'amont et le manifeste suffisant à rendre le verdict. Son job ne déclare
donc pas d'`environment` et ne peut pas lire la clé du proxy. Les applications en
pause sont écartées, comme pour les bases, rien n'y étant jamais déployé. Les
deux propositions refusent de tourner dans le même passage : elles écrivent
`pr-title.txt` et `pr-body.md` au même endroit et poussent sur deux branches
distinctes.

**[fait]** Aucun champ pour désactiver le relevé, ni par outil ni par
application. Il ne lit que des avis publics et n'écrit rien sans pull request :
un interrupteur ne servirait qu'à taire une faille connue, et cette décision n'a
pas sa place dans un fichier versionné. Une application qu'on ne veut pas voir
bouger se met en pause, ce qui la laisse constatée sans rien proposer. Un faux
positif se corrige par `tool.upstream`, qui désigne le bon dépôt.

**[fait]** Une surveillance muette dit qu'elle a regardé : le passage annonce le
nombre d'avis confrontés et sur combien de dépôts. Sans ce décompte, un amont qui
ne publie rien sur les versions en service et un relevé en panne rendent
exactement le même silence.

**[fait]** Veille de la fin de vie de la ligne en service. Les versions du lock
sont confrontées à ce que l'éditeur annonce pour leur ligne de versions, lu chez
endoflife.date (`GET /api/v1/products/{nom}`). L'outil savait déjà veiller sur
les failles de l'amont et sur la dépréciation d'un stack, mais rien ne disait
quand la ligne suivie cesse d'être supportée : la borne `allowedVersions` du
preset Metabase est tenue à la main, son commentaire dit de l'éditer au prochain
changement de support long, et personne n'était prévenu de ce changement. Il a
fallu une recherche manuelle pour établir que la 0.65, plus récente et donc
tentante, sortait du support long et mourait onze mois avant la 0.64 en service.

**[fait]** La version 1 de l'API est préférée à la version 0 pour une raison de
forme. La v0 écrit `eol` et `lts` tantôt en booléen tantôt en date,
`"lts":"2026-10-28"` chez nodejs, `"eol":true` sur une ligne déjà morte : lire
cette union demanderait de trancher à chaque champ ce qu'une valeur veut dire, et
une erreur y rendrait « supportée » une ligne qui ne l'est plus. La v1 sépare le
drapeau de la date, `isEol` et `eolFrom`, `isLts` et `ltsFrom`, et porte un
`schema_version`.

**[fait]** Le rapprochement entre un outil et un produit de la source est déclaré,
jamais dérivé de sa variable de version. C'est la règle que les modules d'outil
s'imposent déjà, pour la même raison : un mauvais rapprochement daterait la
fin de vie d'un autre produit, ce qui est pire qu'une fin de vie inconnue. Le nom
vient du module de l'outil ou de `tool.upstream.lifecycle`, et un outil qui n'en
a pas n'est pas interrogé du tout. Le dépôt `SonarSource/sonarqube` publie
aujourd'hui la Community Build numérotée `26.x`, donc `sonarqube-community` et non
la `sonarqube-server` numérotée par année, qui est un autre produit.

**[fait]** La ligne en service est celle dont les composants préfixent la version
jugée, la plus précise quand plusieurs le font. La lecture est numérique et non
textuelle : en chaîne, `0.65` préfixerait `0.6`. Les lignes retenues sont ensuite
celles que le champ `line` rend comparables à la version jugée. Chez Metabase le
premier chiffre désigne l'édition : sans ce filtre, une ligne `1.x` de
l'Enterprise passerait pour un support long plus récent que la `0.64` de l'OSS,
quand c'est un changement d'édition. Limite assumée, chez un outil où `line`
désigne bien la majeure, un support long de la majeure suivante n'est pas nommé ;
c'est la fin de support de la ligne en service qui est signalée, et elle seule
force la décision.

**[fait]** Deux signalements de nature différente, rangés à deux endroits. Une
fin de support proche ou dépassée est une date qui tombe, comme la dépréciation
d'un stack : elle part dans les échéances, donc au journal, dans l'issue d'état du
parc et dans la notification. Une ligne de support long plus récente n'est pas une
date mais une décision à instruire, et resterait des mois dans l'issue à chaque
passage, ce qui est exactement l'alerte permanente qu'on apprend à ignorer : elle
reste au journal. Une échéance nommant déjà le support long en cours, le constat
ne la répète pas.

**[fait]** Le seuil de l'échéance est de quatre-vingt-dix jours. La politique de
Metabase garantit au moins soixante jours à une ligne ordinaire et au moins
quatorze mois à une ligne de support long : un seuil calé sur soixante ne
laisserait aucune marge sur une ligne courte. Un trimestre laisse le temps
d'instruire la montée en pull request puis de la dérouler sur le parc, ce qui est
le délai réel entre le signal et le dernier déploiement.

**[fait]** La veille ne déploie rien, ne propose aucune pull request et n'édite
pas la borne `allowedVersions`. La ligne suivie reste une décision humaine, portée
par le preset ; cette veille dit seulement quand la reprendre.

**[fait]** Une version qu'aucune ligne de la source ne porte est dite sans
verdict, elle ne passe pas pour supportée. C'est le cas de l'édition Enterprise
de Metabase, que la source ne liste pas, et d'une version fraîchement publiée que
la source n'a pas encore référencée : `26.11.0.134175` existe en tag du dépôt
SonarQube alors que la source s'arrête à la ligne `26.10`. Une version glissante
ne tranche pas non plus, pour la raison qui l'écarte déjà des avis. Et comme pour
les avis, une veille muette dit qu'elle a regardé : le passage annonce le nombre
de lignes relevées et sur combien de produits, sans quoi une ligne que rien ne
menace et un relevé en panne rendraient le même silence.

**[fait]** Une ligne dont la source ne date pas la fin se dit elle aussi, pour la
même raison et au même endroit. Elastic n'annonce aucune date, donc les lignes de
Kibana et de Logstash n'en portent pas, et ces deux outils sont dans la table :
une fin qu'on ne sait pas dater n'est ni proche ni lointaine, et la taire la
faisait compter parmi les lignes que rien ne menace. Le premier jet le faisait,
et deux relectures indépendantes l'ont attrapé là où les tests du verdict seul ne
pouvaient pas : ils vérifiaient que le verdict n'était pas daté, jamais ce que le
passage en disait.

**[fait]** Une date est validée sur le calendrier et pas seulement sur sa forme.
`2026-13-01` et `2026-11-32` passent l'expression `\d{4}-\d{2}-\d{2}` et rendent
`NaN` à la lecture, soit exactement le `NaN` contre lequel le garde existe :
`NaN <= seuil` étant faux, la ligne ne devenait pas une échéance, et comme la
date n'était pas nulle elle ne devenait pas non plus un constat. Les deux portes
se refermaient et le passage ne disait plus qu'« aucune ligne n'approche de sa fin
de support ». `2026-02-31` ne rend pas `NaN` mais roule au 3 mars, et compter les
jours depuis une date que personne n'a annoncée est un autre faux. Le détour par
`toISOString` attrape les deux : une date impossible n'en revient jamais à
l'identique. La chaîne qui ressemble à une date était ainsi moins bien traitée que
celle qui n'y ressemble pas.

**[fait]** Une source de fin de vie injoignable laisse une échéance, et non un
parc sain. Sans elle, `warnings` redevenait vide, le rapport repassait en état
sain et l'action qui notifie annonçait un retour à la normale sur un parc dont la
ligne peut avoir cessé de recevoir des correctifs : un 503 chez la source
suffisait à envoyer cette fausse bonne nouvelle, la veille n'ayant ni colonne ni
rangée dans l'issue. C'est le garde que `readStacks` pose déjà sur une liste de
stacks illisible, avec le même motif, une surveillance muette étant indiscernable
d'un parc sain.

**[fait]** Une ligne de support long qui meurt avant la ligne en service n'est pas
nommée comme issue. C'est le travers même que cette veille existe pour éviter, un
cran plus haut : se laisser attirer par un numéro plus récent dont le support
s'arrête plus tôt. La candidate qui régresse est écartée avant le choix, donc elle
ne masque pas une ligne plus ancienne qui, elle, vit plus longtemps. Quand l'une
des deux fins n'est pas datée, rien ne se compare : la ligne est nommée avec sa
date, et c'est au lecteur de juger. Le constat porte d'ailleurs la fin de la ligne
en service à côté de celle qu'il propose, sans quoi ce lecteur ne peut voir ni ce
que la montée lui gagne, ni qu'elle ne lui gagne rien.

**[fait]** Le seuil ne dépend pas de l'heure du passage. La borne vaut minuit UTC
et l'instant de comparaison est celui de l'exécution : arrondi au plus proche, une
passe de l'après-midi voyait quatre-vingt-onze jours pleins comme quatre-vingt-dix
et déclenchait le seuil un jour trop tôt. L'arrondi au jour supérieur donne de
surcroît le compte calendaire, celui qu'un lecteur attend : du 4 novembre 2026 au
1er décembre 2027, trois cent quatre-vingt-douze jours et non trois cent
quatre-vingt-onze.

**[fait]** Les trois raisons d'un verdict absent se disent séparément : une source
illisible, une version qu'on ne sait pas lire et une version qu'aucune ligne ne
porte. Les dire sous la même phrase en rendait deux fausses, une version flottante
n'étant pas absente de la source, qui porte bien sa ligne. C'est le champ
`missing` que le relevé des avis porte déjà pour la même raison.

**[fait]** Une date hors forme est distinguée d'une absence de date, et retenue
telle quelle. Le garde qui la ramène à « pas de date » existe pour éviter un
`NaN`, puisque `NaN <= seuil` est faux et laisserait la ligne passer pour
supportée. Mais les deux cas ne demandent pas la même chose : l'absence est un
fait de l'éditeur, la forme inattendue dit que la source a changé et se corrige
dans le moteur. Les confondre perdrait le seul signal de ce changement, y compris
le retour à la forme de la version 0 de l'API, où cette borne s'écrit en booléen.
C'est la distinction que le relevé des avis fait déjà entre une plage absente et
une plage illisible.

**[fait]** Un appel réseau par outil, et un verdict par couple outil, ligne et
version. Sept instances du même outil donneraient sept fois la même requête, et
un parc hétérogène juge chaque version qu'il porte sans relire la source. Les
deux mécanismes sont distincts et un parc homogène ne les sépare pas : le test du
compteur d'appels passait sans le cache, la mémoire du verdict par couple y
suffisant. Il porte désormais deux versions du même outil.

**[fait]** Veille du contenu des buildpacks. Le tableau de bord confronte ce que
le dernier build réussi a installé à ce qu'un rebuild installerait aujourd'hui :
le JDK de `Scalingo/buildpack-jvm-common` et l'image de pile. La frontière tient
en trois conditions : figé au build, lisible précisément après coup, corrigé par
un rebuild. Le contenu de la pile reste l'affaire de Scalingo, sans signal par
paquet, mais l'adopter est l'affaire du parc, puisque seul un rebuild la fait
entrer. Le code des buildpacks n'a pas de flux de failles. Les bibliothèques
embarquées dans l'outil relèvent des avis de son amont.

**[fait]** Le signal est le retard de patch, et non la correspondance précise
entre une version et des CVE. Sur un JDK `25.0.4.1` en service le 2026-11-18,
un mois après la mise à jour d'Oracle qui le rendait vulnérable, les sources
répondaient ainsi :

- le NVD ne disait rien : ses CVE d'octobre étaient toutes en attente
  d'analyse, il énumère des versions Oracle exactes sans plage, et son CPE pour
  Zulu est abandonné depuis 2023 ;
- OSV ne disait rien sur octobre, et rendait des faux positifs de juillet faute
  de lire une version à quatre composants ;
- endoflife.date disait « à jour » : sa ligne Zulu est saisie à la main et
  restait bloquée à `25.0.4.1` ;
- le catalogue KEV ne compte que des entrées Java de 2010 à 2016 ;
- les avis d'OpenJDK et le CSAF d'Oracle disaient juste dès le jour même, mais
  en HTML pour les premiers, et en cinq mégaoctets de versions Oracle pour le
  second.

Seul l'inventaire du buildpack disait à la fois que la version était dépassée
et ce qu'un rebuild installerait.

**[fait]** La prévision reproduit la requête du buildpack, `inventory::query`.
Elle lit le sélecteur `java.runtime.version` du `system.properties` au commit
déployé, à la façon de `java_properties::get`. Elle le résout par l'alias de
l'inventaire, à la référence que suit le buildpack. Puis elle vérifie qu'un
artefact existe pour la pile de l'application. Cette pile se traduit en pile
Heroku, et `scalingo-20` lit un inventaire à part, figé par Scalingo. Un alias
sans artefact pour la pile n'est pas un build périmé : le build échouerait au
lieu d'installer quoi que ce soit, et la prévision le dit.

**[fait]** Une échéance quand Scalingo n'a pas repris, depuis plus de sept
jours, une version qu'Heroku publie pour un alias suivi. Le dépôt de Scalingo est
un fork d'Heroku, dont un robot met l'inventaire à jour un à trois jours après
chaque correctif ; Scalingo fusionne ensuite à la main. Le retard ordinaire va de
quelques heures à deux semaines, et le seuil de sept jours en lève une partie,
au prix d'une échéance de plus. Il n'est pas borné. Entre février et août 2025,
Scalingo n'a rien fusionné, et la ligne 17 a sauté toute la mise à jour
d'avril : cent huit jours d'exposition qu'aucun rebuild ne pouvait corriger et
que rien ne signalait. La date de départ est celle du premier commit d'Heroku qui
porte la version, retrouvée en remontant l'historique de son inventaire ; cet
historique n'est lu qu'en cas de retard. Un alias épinglé par une référence de
buildpack n'est pas confronté : l'épinglage est un choix.

**[fait]** L'inventaire de `scalingo-20`, figé par choix de Scalingo, n'est pas
confronté à celui d'Heroku : son écart n'est pas un retard que le support
reprendrait, et la seule sortie est de changer de pile. Un buildpack épinglé
non plus, l'épinglage étant un choix.

**[fait]** Une source muette laisse une échéance, et non un parc sain : un
inventaire, un `system.properties`, l'inventaire d'Heroku ou son historique
illisibles. C'est la doctrine de la fin de vie et des stacks. Un retard établi
dont la date manque reste une échéance. Un journal de build illisible, ou une
ligne de JDK introuvable alors que jvm-common a tourné, aussi : sans ligne au
tableau ni échéance, le JDK disparaîtrait sans bruit, et un changement de format
du buildpack, déjà arrivé le 2025-02-26, passerait inaperçu. Une exception levée
par la prévision, sur un inventaire hostile par exemple, devient elle aussi une
échéance au lieu d'emporter le rapport du passage. Un `system.properties`
absent, lui, est un fait : la prévision se tait sans échéance. La règle d'âge ne
dépend d'aucune de ces sources et continue de tourner.

**[fait]** Le binaire oauth2-proxy est relevé et affiché, sans prévision ni
verdict. Sa version est le défaut que son buildpack écrit en dur avec la somme
de contrôle qui va avec. La corriger passe par une pull request sur ce
buildpack, où Renovate monte les deux d'un même commit, et non par le watcher ;
la règle d'âge reprend ensuite ce défaut. Juger ses avis par le relevé de la
section précédente aurait de surcroît rendu un faux positif permanent : un avis
écrit `> v7.5.0` avec un correctif `> v7.15.4` couvre, lu tel quel, jusqu'à la
dernière release.

**[fait]** Coût par passage : aucun appel à Scalingo de plus, le journal étant
déjà lu pour les buildpacks, et la liste des stacks pour leur dépréciation. Il
faut en plus un fichier brut de GitHub par inventaire et par commit déployé
distinct, et l'inventaire d'Heroku. Tout est mémorisé par adresse, échec
compris.

**[fait]** Surveillance des stacks. Chaque application est confrontée à la liste
des stacks de sa région, qui portent une date de dépréciation. Un stack en fin de
vie ne casse rien le jour même : il cesse d'abord de recevoir des correctifs,
puis les builds finissent par échouer. C'est typiquement l'échéance qu'on ne voit
pas venir sans la surveiller.

**[fait]** Une échéance remonte sans faire échouer la convergence. Elle apparaît
dans l'issue et la notification, dans une section distincte des pannes, mais le
code de sortie reste nul : sinon le parc resterait rouge des mois durant alors
que rien ne cloche aujourd'hui.

**[fait]** Surveillance des versions de bases. Le champ `next_version_id` dit
qu'une montée est disponible, et c'est tout ce que l'API expose : aucune date de
fin de vie, contrairement aux stacks. Le constat est donc « il existe plus
récent », pas « celle-ci expire le tant », et il est rangé parmi les échéances,
sans urgence.

**[fait]** L'audit relève lui aussi les versions de bases, mais seulement pour
les applications qui ont un blob de sauvegarde, c'est-à-dire celles du manifeste.
Balayer toutes les applications du compte doublerait le nombre d'appels pour une
information qu'on ne suit pas.

**[fait]** Ce relevé se fait en série, après la collecte parallèle. Chaque appel
à `db-api` coûte deux requêtes Scalingo au proxy, l'échange du jeton de compte
puis l'obtention du jeton d'addon : mené dans la collecte à cinq voies, il
portait la charge à une vingtaine de requêtes simultanées et Scalingo répondait
504. Les bases à relever sont celles du manifeste : les enchaîner ne coûte que
quelques secondes.

**[fait]** Une base devient pilotée quand le manifeste déclare sa version
attendue. Sans ce champ elle reste simplement surveillée : le passage à l'un ou
l'autre régime est une décision explicite, le watcher ne s'attribue pas des bases
qu'on ne lui a pas confiées.

**[fait]** La décision de monter passe par une pull request. Un workflow
quotidien relève les bases pilotées, résout le nom de la version suivante et
ouvre une pull request qui fait avancer le manifeste d'un cran. La fusionner
autorise la montée sans la déclencher : la réconciliation l'applique ensuite,
précédée d'une sauvegarde dont l'échec l'annule.

**[fait]** Ce relevé ne touche rien d'autre que le manifeste. `--propose-db` sort
avant le chargement du lock : ni déploiement, ni sauvegarde, ni réconciliation.
Il déroulait auparavant toute la vague avant de proposer. Des déploiements réels
partaient alors dans le groupe de concurrence `propose-db`, à côté de la
réconciliation, et le lock qu'ils mettaient à jour n'était jamais commité, le
workflow n'ajoutant que le manifeste. L'action vérifie aussi que le lock n'a
pas bougé avant de pousser.

**[fait]** Renovate ne peut pas tenir ce rôle. Une version de base Scalingo n'est
pas une dépendance publiée quelque part mais un état de la plateforme, et aucune
datasource ne l'expose. Le watcher ouvre donc lui-même cette pull request, seul
endroit du projet où il en crée une.

**[fait]** Une montée qu'on a décidé de retenir n'est pas signalée comme une
échéance. Après avoir monté quatre bases au dernier palier de leur majeure,
chacune annonçait « une version plus récente est disponible » : c'était le saut
vers la majeure suivante, écarté volontairement. L'issue serait restée ouverte
indéfiniment à réclamer ce qu'on avait choisi de ne pas faire, ce qui est
précisément l'alerte permanente qu'on apprend à ignorer.

**[fait]** Le titre et le corps de la pull request sont réécrits à chaque
passage. `--propose-db` les écrit dans `pr-title.txt` et `pr-body.md`, sous
`--out-dir`, seulement quand il modifie le manifeste, et l'action ouvre ou
met à jour la pull request avec. La branche étant réutilisée d'un passage à
l'autre pour ne pas accumuler une pull request par passage, une pull request
déjà relue peut se retrouver à porter autre chose : son libellé doit donc nommer
les applications qu'elle concerne maintenant, et non ce qui avait été proposé la
fois précédente.

**[fait]** Un saut de majeure du moteur, PostgreSQL 16 vers 17 par exemple, n'est
ni proposé ni appliqué sans l'avoir autorisé par `database.major: allowed`. Une
majeure ne se retourne pas, prend bien plus longtemps qu'un correctif et peut
demander des ajustements applicatifs. Rien n'oblige à la franchir tôt, les
majeures PostgreSQL restant supportées cinq ans. Le refus vaut aussi à
l'application, au cas où le manifeste aurait été édité à la main.

**[fait]** Une seule version d'écart par pull request. L'API ne sait monter que
vers la version immédiatement suivante, et le watcher refuse une cible qui n'est
pas celle-là plutôt que d'enchaîner des montées que personne n'a décidées. Un
retard de plusieurs versions se rattrape en autant de pull requests.

**[fait]** Les montées sont menées en série et jamais de front : elles coupent le
service, les mener ensemble multiplierait l'indisponibilité au lieu de l'étaler.

**[à faire]** Interface de consultation. Le tableau de bord Renovate couvre le
besoin en attendant.

**[à faire]** Gestion des dépôts applicatifs privés, qui demanderait de résoudre
une URL signée temporaire via l'API GitHub avant de la transmettre à Scalingo.

**[fait]** Le tableau de bord porte un tableau par chose surveillée : l'outil,
sous son nom, les avis de sécurité de son amont, les bases, les buildpacks.
Chacun donne la version en service, ce qui est disponible en amont, et l'état.
Les versions lient vers leur annonce : les releases GitHub du dépôt amont de
l'outil, le changelog Scalingo pour les bases, avec son ancre par version. Le
tableau des avis lie chaque avis vers sa page `security/advisories`.

**[fait]** Chaque tableau porte une légende de sa colonne `État`, juste en
dessous. Les valeurs ne veulent pas dire la même chose d'un tableau à l'autre :
`en écart` parle d'une convergence à venir, `non relevée` d'une valeur qu'on
affiche sans l'avoir constatée, `suit sa branche` d'un buildpack non épinglé. Les
laisser sans explication obligeait à connaître le code pour les lire.

**[fait]** Le tableau de bord porte les accents, contrairement aux journaux : il
est lu par des humains sur GitHub, pas dans un terminal.

**[fait]** La colonne de mise à jour dit « non » plutôt que de rester vide quand
rien n'est disponible, et nomme la version accessible sinon. Pour le dépôt
applicatif, elle distingue trois cas : un commit en avance, une branche
introuvable, ou un dépôt qui a changé depuis le dernier déploiement.

**[fait]** Les buildpacks n'étant pas épinglés, leur colonne de mise à jour
compare la tête de leur dépôt à la date du dernier déploiement. C'est la seule
façon de voir qu'un redéploiement embarquerait du code différent.

**[fait]** Une version de base non relevée est présentée comme déclarée et non
comme constatée. C'est le cas d'une base que l'accès ne permet pas de lire, faute
de blob de sauvegarde par exemple : afficher la cible du manifeste sans le dire
la ferait passer pour un constat.

**[fait]** L'équipe n'est prévenue que sur un changement d'état, pas à chaque
retouche du tableau de bord. Celui-ci bouge dès qu'une version paraît en amont,
ce qui n'est pas un évènement : le watcher pose donc un marqueur explicite que le
workflow compare à celui déjà en place. Se fonder sur le texte rendu aurait fait
sonner l'équipe à chaque release de Metabase.

**[fait]** Une issue permanente décrit l'état de la convergence, sur le modèle du
tableau de bord Renovate. Elle n'est jamais refermée : son corps est réécrit à
chaque passage et dit « rien à signaler » quand tout va bien. Le modèle
précédent, qui ouvrait puis refermait une issue par épisode, en avait produit
sept en dix jours, sans historique commun et sans endroit stable à mettre en
favori. La chaîne tourne seule la nuit : un échec ou une
quarantaine n'était connu de personne avant que quelqu'un pense à ouvrir les
exécutions.

**[fait]** Le label et le titre de cette issue sont des inputs des actions,
`etat-parc` et `Parc Scalingo : etat de la convergence` par défaut.

**[fait]** Le corps de l'issue décrit l'état courant plutôt que l'historique.
Réécrire ce corps ne prévient personne, contrairement à un commentaire : chaque
passage peut donc le remettre à jour sans noyer l'équipe sous une notification
par créneau.

**[fait]** Le pied porte deux dates, celle du dernier changement du parc et
celle du dernier passage du watcher. Avec le seul horodatage du changement, un
parc calme et une chaîne arrêtée affichaient exactement le même tableau : rien
ne disait si la surveillance tournait encore, et il fallait ouvrir les
exécutions pour le savoir.

**[fait]** Notification sur les seuls changements d'état, vers un ou plusieurs
canaux : Teams (carte adaptative des Workflows Power Automate), webhook au
format Slack (Slack, Mattermost, Rocket.Chat, Tchap via une passerelle comme
slack2tchap), Matrix en direct avec un compte bot (Tchap compris, faute de
webhook entrant). Une quarantaine qui dure ne sonne pas
à chaque passage : passé la première alerte, le canal reste silencieux
jusqu'à ce que la situation change ou se résolve. Sans canal configuré,
seule l'issue est tenue à jour.

**[fait]** Une notification qui échoue n'échoue pas la convergence. Elle est
signalée en avertissement du job, l'issue restant de toute façon à jour.

**[fait]** Notifications Scalingo de fin de déploiement et de sauvegarde, vers
le relais : voir « Relais et notifiers » plus haut.

**[à faire]** Notifications Scalingo pour les évènements que le watcher ne voit
pas : crash d'une application, dépassement de quota. Le provider Terraform de
Scalingo a une ressource dédiée, plutôt que de réécrire l'alerting.

---

## 9. Distribution

**[fait]** Actions composites publiques dans `actions/` : `reconcile`, `apply`,
`validate`, `propose-db` et `propose-security`, appelées dans un pas d'un job du
parc. Le dépôt consommateur déclare les déclencheurs, le cron et le job (runner,
environment, permissions, groupe de concurrence), et passe ses secrets en
inputs. Les chemins des fichiers du parc, le label et le titre du tableau de
bord, les messages de commit et les branches de proposition sont des inputs.

**[fait]** Les workflows réutilisables (`on: workflow_call`) des versions 1.x
sont retirés en v2. Un workflow réutilisable d'une autre organisation n'accède
pas aux runners auto-hébergés de l'appelant, même avec un `runs-on` passé en
input. Une action composite tourne dans le job de l'appelant, donc sur son
runner. Le parc betagouv, dans une autre organisation que l'outil, en avait
besoin.

**[à faire]** `heartbeat-url: ${{ secrets.HEARTBEAT_URL }}` passé à l'action
`reconcile` par l'appelant du starter, et la veille de silence dans sa checklist
d'installation. La pull request de migration du starter en 2.0.0 les porte.

**[fait]** Chaque action récupère le dépôt du parc avec `push-token`, sauf avec
`checkout: "false"`. Elle copie ensuite l'outil en `.scalingo-watcher/` dans le
workspace (`actions/copy-tool.sh`), puis installe Node et pnpm aux versions de
l'outil (sous-action `setup`). Le runner télécharge l'outil entier au sha de
l'action, mais hors du workspace. Or une composite ne résout `uses: ./` que
contre le workspace, et setup-node refuse un `cache-dependency-path` hors du
workspace. Le dépôt consommateur n'a ni `package.json` ni `.nvmrc`.

**[fait]** Sous-actions internes dans `actions/` : `setup`, `signaler` (tableau
de bord et notification), `commit-lock` (push du lock rejoué, et arbitré par sa
date quand deux passages l'ont écrit).

**[fait]** Les inputs d'une action sont des chaînes. Les conditions comparent
donc à `'true'`. `!inputs.dry-run` vaudrait toujours faux, `'false'` étant une
chaîne non vide, et le lock ne serait jamais consigné. Un test refuse cette
forme.

**[fait]** GitHub ne vérifie pas les inputs d'une action. Un input inconnu ne
donne qu'un avertissement, un input `required` absent arrive vide. `required`
marque donc ce que l'appelant doit écrire, secrets compris, même vides.
`dry-run` de `reconcile` n'a pas de défaut et n'accepte que `true` ou `false` :
une clé mal orthographiée arrête le passage au lieu de déployer.

**[fait]** Le verrou de la convergence est déclaré par le parc : groupe
`scalingo-apply`, `cancel-in-progress: false` et `queue: max`, sur les jobs qui appellent
`reconcile` et `apply`. L'action `validate` relit les workflows du parc en pull
request (`src/callers.ts`). Elle refuse un appel de `reconcile` ou `apply` hors
de ce groupe ou sans `queue: max`, une proposition sans groupe propre ou sous
`scalingo-apply`, un même groupe déclaré à la
fois au niveau du workflow et du job (GitHub annule alors le run pour
interblocage), un `cancel-in-progress` autre que `false` à l'un des deux
niveaux, un input inconnu, un input requis absent, des appels épinglés à des
versions différentes, et un appel restant d'un workflow réutilisable. Ne
reconnaître aucun appel donne un avertissement : `validate` étant elle-même un
appel, le contrôle n'a alors pas lu les workflows du parc.

**[fait]** Contrôles avant tout passage : `gh` présent quand l'action en a
besoin (tableau de bord, pull requests), accès à Scalingo présent hors plan,
avertissement en plan sans accès. Le runner doit fournir `bash`, `git`, `tar` et
`gh`. L'image `ghcr.io/actions/actions-runner` n'a pas `gh`.

**[fait]** Les actions tierces qu'appellent les actions de l'outil sont
épinglées par sha. Un parc dont la politique Actions exige l'épinglage par sha
peut ainsi les appeler.

**[fait]** Le job du parc lit directement les secrets de l'environment qu'il
déclare. La contrainte des workflows réutilisables, où un secret non mappé
arrivait vide même rangé dans l'environment, a disparu avec eux.

**[fait]** La CI de l'outil exécute `validate`, `apply` et `reconcile` en plan
sur le parc de test, depuis un autre dossier que `.scalingo-watcher` pour
exercer la copie. Un test vérifie les `action.yml` : clés admises dans un pas de
composite, épinglage par sha, copie de l'outil avant tout `uses: ./`.

**[à faire]** Un passage réel depuis le runner auto-hébergé d'un parc d'une
autre organisation. Le comportement est établi par le code du runner et la
documentation de GitHub, pas observé.

**[fait]** Chemins des fichiers du parc en options (`--manifest`, `--lock`,
`--fgp`), relatifs au répertoire courant. Le schéma est lu à côté du moteur, quel
que soit le répertoire courant.

**[fait]** Sorties d'un passage dans `--out-dir`, par défaut
`$RUNNER_TEMP/scalingo-watcher` en CI et en local un répertoire privé
`scalingo-watcher-XXXXXX` du répertoire temporaire du système, nouveau à chaque
passage et affiché à sa création, plus rien dans le dépôt : un fichier produit à
côté du lock finit tôt ou tard commité avec lui.

**[fait]** Deux modes d'accès à Scalingo, en local comme dans les actions :
`SCALINGO_API_TOKEN` en direct, ou `FGP_KEY` et `fgp.json`. L'adresse du proxy
est lue dans `fgp.json`. `fgp-blobs` vise le proxy choisi par `--url` et affiche
la commande `gh secret set` pour le dépôt courant.

**[fait]** Presets Renovate versionnés avec l'outil : `base`, `metabase` et
`watcher`, étendus par tag par le consommateur.

**[fait]** Dépôt starter `incubateur-ademe/scalingo-parc-template` : manifeste
d'exemple fictif, `renovate.json`, workflows appelants, et checklist
d'installation. Seule source de son contenu, tenu à jour par Renovate comme un
parc. La CI de l'outil vérifie que chacun de ses appels est conforme à la
version de l'outil qu'il épingle : secrets mappés pour un workflow de la v1,
inputs et verrou pour une action. Ce que la version en cours change est annoncé
en avertissement.

**[à faire]** Passer le starter aux actions, appelant de `propose-security`
compris, une fois la v2 publiée. Il ne peut épingler qu'une version publiée.

**[à faire]** Migrer à la main les parcs ADEME et betagouv vers la v2. Renovate
ne transforme pas un appel de workflow en appel d'action : sa pull request de
montée majeure ne change que le sha, et casserait les appelants une fois
fusionnée.

**[fait]** Releases par release-please sur les commits conventionnels : pull
request de release tenue à jour, tag `vX.Y.Z` et release GitHub à la fusion,
tag majeur `vX` déplacé sur le même commit.

**[fait]** Licence MIT et `publiccode.yml` pour les catalogues de logiciels
publics.

**[fait]** Identifiants de code en anglais, messages affichés, commentaires et
documentation en français.

**[fait]** Publication : dépôt public de l'outil, ruleset qui rend les tags
`vX.Y.Z` immuables, releases depuis `v1.0.0`, dépôt starter.

**[à faire]** Outils autres que Metabase de bout en bout. Le moteur les prend en
charge, mais seul Metabase a un preset d'outil, et les modules se limitent aux
dépôts vérifiés. La recette d'ajout est dans le README.

## 10. Tableau de bord

`writeIncident()` écrit `incident.md` dans le répertoire de sortie, et
`actions/signaler` le publie tel quel dans une issue étiquetée `etat-parc`,
réécrite à chaque passage et jamais refermée. Le même fichier sert de rapport
d'incident. Le marqueur `<!-- etat: sain|intervention -->` sépare les tableaux
de ce qui demande une intervention, et `src/notify.ts` n'envoie que ce qui le
suit.

Le corps ne porte que l'état du parc. Le vocabulaire des colonnes et la méthode
des relevés vivent ici, et le rapport y renvoie par un lien au tag qui tourne.

Une section « Déploiement en cours » liste les applications en vol, l'étape
qu'elles attendent et depuis quand, et la raison d'un déploiement arrêté. Elle
précède le marqueur : un déploiement qui avance n'est pas un changement d'état,
et le tableau le dit sans faire sonner l'équipe à chaque étape. Une reprise
(`--resume`) ne relève ni les avis, ni les bases, ni les échéances : réécrire le
tableau sans eux ferait retomber le marqueur sur `sain`. Elle ne le réécrit donc
qu'à la fermeture du déploiement, avec tout le reste.

### États du tableau des applications

| État | Ce qu'il dit |
| --- | --- |
| `conforme` | ce qui tourne correspond au manifeste |
| `en écart` | le manifeste demande autre chose, la convergence le rattrapera |
| `quarantaine` | une tentative a échoué sur cette cible, et elle ne sera pas retentée tant que le manifeste ne change pas |
| `en pause` | l'application est lue à chaque passage, jamais modifiée |

### États du tableau des avis de sécurité

| État | Ce qu'il dit |
| --- | --- |
| `indemne` | aucun avis ne porte sur la version en service |
| `affectée` | au moins un avis la couvre, et la colonne `Correctif` donne la version qui en sort |
| `plage illisible` | un avis existe dont la plage de versions a une forme inattendue, il reste hors du verdict |
| `sans verdict` | les avis n'ont pas pu être lus, ou la version en service est incomparable |

### États du tableau des bases de données

| État | Ce qu'il dit |
| --- | --- |
| `relevée` | la version a été lue sur Scalingo |
| `non relevée` | la valeur affichée vient du manifeste |
| `en pause` | la base est lue, jamais sauvegardée ni montée |

### États du tableau des buildpacks

| État | Ce qu'il dit |
| --- | --- |
| `suit sa branche` | le buildpack est déclaré sans référence fixe, chaque build reprend la tête de sa branche par défaut, et la colonne de mise à jour compare cette tête à la date du dernier déploiement |
| `épinglé` | une référence fixe est déclarée, et le build garde la même tant qu'on ne la change pas |

### États du tableau des runtimes

| État | Ce qu'il dit |
| --- | --- |
| `à jour` | un rebuild installerait la même version, ou une plus ancienne |
| `rebuild utile` | un rebuild installerait plus récent : la réconciliation le fera la nuit qui suit les sept jours du build, hors pause et hors suspension, et `--rebuild --app` le fait sans attendre sur une application qui n'est pas en pause |
| `sans verdict` | la colonne de prévision dit pourquoi : journal illisible, ligne du JDK absente, journal antérieur à la version complète, majeure non fixée par `system.properties`, buildpack non suivi ou chargé sans `.git`, source illisible |
| `relevé` | la version est lue au journal, sans prévision : c'est le cas d'oauth2-proxy, dont la version suit le défaut de son buildpack |

La ligne `pile` compare l'image du dernier build réussi à l'image courante de la
pile de l'application. La colonne `Dernier build` dit « avant le » quand le
dernier déploiement est un échec postérieur au build en service.

### Méthode des relevés d'avis

Les avis sont lus sur le dépôt amont de l'outil, seule source qui les porte. Un
outil installé par un buildpack depuis une variable d'environnement
n'appartient à aucun écosystème de paquets, donc aucune alerte de dépendance ne
l'atteint et Renovate ne peut pas tenir ce rôle.

La comparaison porte sur la version que le lock dit en service, qui peut
différer de celle que le manifeste demande. Le correctif indiqué est la version
la plus basse de la ligne en service qu'aucun de ces avis ne couvre, et
`--propose-security` ouvre la pull request qui la porte.

Une faille sans correctif atteignable dans sa ligne reste au tableau sans
demander d'intervention : la réclamer à chaque passage en ferait une alerte
permanente. Une application en pause y reste pour la même raison, son correctif
fût-il atteignable, puisque rien n'y est déployé.

Le catalogue KEV de la CISA est consulté à part. Il ne retient que les failles
exploitées dans la nature, et une entrée qui y figure justifie de monter la
version sans attendre le délai de décantation.
