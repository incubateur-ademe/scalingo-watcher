# Changelog

## [2.1.0](https://github.com/incubateur-ademe/scalingo-watcher/compare/v2.0.0...v2.1.0) (2026-12-18)


### Nouveautés

* **tools:** suivre n8n ([#66](https://github.com/incubateur-ademe/scalingo-watcher/issues/66)) ([a3eeace](https://github.com/incubateur-ademe/scalingo-watcher/commit/a3eeaceda26008ab2e07ee04f1a8969c4e85c9e5))

## [2.0.0](https://github.com/incubateur-ademe/scalingo-watcher/compare/v1.7.0...v2.0.0) (2026-12-12)


### ⚠ BREAKING CHANGES

* **actions:** les actions composites remplacent les workflows reutilisables ([#56](https://github.com/incubateur-ademe/scalingo-watcher/issues/56))

### Nouveautés

* **actions:** les actions composites remplacent les workflows reutilisables ([#56](https://github.com/incubateur-ademe/scalingo-watcher/issues/56)) ([8617444](https://github.com/incubateur-ademe/scalingo-watcher/commit/8617444f3c0e332664fd55a74756e023bc4e2175))
* **apply:** suivre les runtimes des buildpacks et refaire les builds de plus de 7 jours ([#59](https://github.com/incubateur-ademe/scalingo-watcher/issues/59)) ([44a9f8e](https://github.com/incubateur-ademe/scalingo-watcher/commit/44a9f8e3eb8cfb75cf46953e84e947939b12aad9))

## [1.7.0](https://github.com/incubateur-ademe/scalingo-watcher/compare/v1.6.0...v1.7.0) (2026-12-02)


### Nouveautés

* **apply:** un deploiement avance par passages, sans tenir la CI ([#58](https://github.com/incubateur-ademe/scalingo-watcher/issues/58)) ([ecbb713](https://github.com/incubateur-ademe/scalingo-watcher/commit/ecbb71341a27061e1e7816416c14dcbcc1b479cd))
* **reconcile:** battre aupres d'une veille de silence apres chaque passage planifie ([#57](https://github.com/incubateur-ademe/scalingo-watcher/issues/57)) ([11083a0](https://github.com/incubateur-ademe/scalingo-watcher/commit/11083a01e6fb0819840397c292f33d4a543c3cbf))


### Corrections

* **deps:** bump pnpm/action-setup from 6.1.0 to 6.1.1 in /actions/setup in the actions group across 1 directory ([#55](https://github.com/incubateur-ademe/scalingo-watcher/issues/55)) ([6384ac4](https://github.com/incubateur-ademe/scalingo-watcher/commit/6384ac4f4cf022ecbb4c1ce124125467d832d5d6))
* **upstream:** lire les disjonctions de bornes hautes par ligne mineure ([#62](https://github.com/incubateur-ademe/scalingo-watcher/issues/62)) ([2424708](https://github.com/incubateur-ademe/scalingo-watcher/commit/242470826c0f364b370e518583214c70d872df79))


### Documentation

* **features:** expliquer pourquoi une montée de l'outil n'est jamais fusionnée seule ([#53](https://github.com/incubateur-ademe/scalingo-watcher/issues/53)) ([9eb4fc9](https://github.com/incubateur-ademe/scalingo-watcher/commit/9eb4fc9d5e2a55f9a8ae2d17fdc52e0a28134a1e))

## [1.6.0](https://github.com/incubateur-ademe/scalingo-watcher/compare/v1.5.0...v1.6.0) (2026-11-10)


### Nouveautés

* **renovate:** le preset base porte le tableau de bord et la plage de fusion ([#51](https://github.com/incubateur-ademe/scalingo-watcher/issues/51)) ([218f77e](https://github.com/incubateur-ademe/scalingo-watcher/commit/218f77e1fe6be99d01a0da95b34fdbf84069ab43))

## [1.5.0](https://github.com/incubateur-ademe/scalingo-watcher/compare/v1.4.0...v1.5.0) (2026-11-09)


### Nouveautés

* **apply:** le tableau de bord donne l'etat, la doc porte le vocabulaire ([#49](https://github.com/incubateur-ademe/scalingo-watcher/issues/49)) ([665b0de](https://github.com/incubateur-ademe/scalingo-watcher/commit/665b0de1cb7e64977b3a71213cfd1c4063c7f7f7))


### Corrections

* **apply:** dire ce qui a ete lu quand l'attente de sauvegarde abandonne ([#48](https://github.com/incubateur-ademe/scalingo-watcher/issues/48)) ([c693a29](https://github.com/incubateur-ademe/scalingo-watcher/commit/c693a299c9b8a107a7b1f57d0ee944cfab157776))
* **apply:** ne conseiller que des deblocages qui aboutissent ([#47](https://github.com/incubateur-ademe/scalingo-watcher/issues/47)) ([cfefc28](https://github.com/incubateur-ademe/scalingo-watcher/commit/cfefc28c9ce5d9978609c3e9a3af4142a28b183d))


### Documentation

* **fgp:** dire quelle version de l'outil doit regenerer les blobs ([#45](https://github.com/incubateur-ademe/scalingo-watcher/issues/45)) ([96dfe66](https://github.com/incubateur-ademe/scalingo-watcher/commit/96dfe664e4fe3ee698883503d6baf5f75447f7e1))

## [1.4.0](https://github.com/incubateur-ademe/scalingo-watcher/compare/v1.3.0...v1.4.0) (2026-11-05)


### Nouveautés

* **apply:** refuser un deploiement qui retire un buildpack en service ([#43](https://github.com/incubateur-ademe/scalingo-watcher/issues/43)) ([897c762](https://github.com/incubateur-ademe/scalingo-watcher/commit/897c762d2670a9a626dfeb6da2a0a597e5a18c6e))
* **tools:** un module par outil, une politique Renovate commune ([#41](https://github.com/incubateur-ademe/scalingo-watcher/issues/41)) ([24012b6](https://github.com/incubateur-ademe/scalingo-watcher/commit/24012b6ef69666f1aa9413756989dc05e0c01f34))


### Corrections

* **apply:** valider toute valeur qui entre dans une URL de l'API GitHub ([#44](https://github.com/incubateur-ademe/scalingo-watcher/issues/44)) ([10a21d6](https://github.com/incubateur-ademe/scalingo-watcher/commit/10a21d62859b1d8f9b91daaa78ddc7f1aae9c511))
* **renovate:** proposer une release de l'outil des sa publication ([#40](https://github.com/incubateur-ademe/scalingo-watcher/issues/40)) ([5bce04f](https://github.com/incubateur-ademe/scalingo-watcher/commit/5bce04ff60c231c791b63fe853b88ac669ea36e4))

## [1.3.0](https://github.com/incubateur-ademe/scalingo-watcher/compare/v1.2.2...v1.3.0) (2026-11-04)


### Nouveautés

* **upstream:** signaler la fin de vie d'une ligne de version ([#36](https://github.com/incubateur-ademe/scalingo-watcher/issues/36)) ([ff7ed5f](https://github.com/incubateur-ademe/scalingo-watcher/commit/ff7ed5f62e76d3f4d00ae3779ac3b51a6edcf8a2))

## [1.2.2](https://github.com/incubateur-ademe/scalingo-watcher/compare/v1.2.1...v1.2.2) (2026-11-04)


### Corrections

* **apply:** exiger une app demarree apres deploiement, refuser une version en service inconnue ([#37](https://github.com/incubateur-ademe/scalingo-watcher/issues/37)) ([daf1936](https://github.com/incubateur-ademe/scalingo-watcher/commit/daf19364747085feacd96019185a42e972ddb9de))

## [1.2.1](https://github.com/incubateur-ademe/scalingo-watcher/compare/v1.2.0...v1.2.1) (2026-11-04)


### Corrections

* **lock:** deux ecritures concurrentes s'arbitrent par la date du releve ([#32](https://github.com/incubateur-ademe/scalingo-watcher/issues/32)) ([ce7811c](https://github.com/incubateur-ademe/scalingo-watcher/commit/ce7811c6292ae329c415b0bce93b98508bab000b))
* **renovate:** ne proposer aucune montee pour une app en pause ([#34](https://github.com/incubateur-ademe/scalingo-watcher/issues/34)) ([5b31149](https://github.com/incubateur-ademe/scalingo-watcher/commit/5b3114915f37f9a34db430374fcec93a2df65dfb))

## [1.2.0](https://github.com/incubateur-ademe/scalingo-watcher/compare/v1.1.2...v1.2.0) (2026-10-30)


### Nouveautés

* relever les avis de securite de l'amont, que Renovate ne peut pas voir ([#29](https://github.com/incubateur-ademe/scalingo-watcher/issues/29)) ([1ddc3e7](https://github.com/incubateur-ademe/scalingo-watcher/commit/1ddc3e7386a8afe59388f44c7208b8342b373afd))
* **apply:** verifier un deploiement, refuser une descente, tenir la quarantaine ([#30](https://github.com/incubateur-ademe/scalingo-watcher/issues/30)) ([919f926](https://github.com/incubateur-ademe/scalingo-watcher/commit/919f926f1e7e3b754aaa3e4a28357e6df1548c3c))

## [1.1.2](https://github.com/incubateur-ademe/scalingo-watcher/compare/v1.1.1...v1.1.2) (2026-10-30)


### Corrections

* **cve:** une version glissante .x n'est plus lue comme x.y.0 face aux failles ([#27](https://github.com/incubateur-ademe/scalingo-watcher/issues/27)) ([2e9dbb1](https://github.com/incubateur-ademe/scalingo-watcher/commit/2e9dbb1c5d138bc874384b4b34e6e07d27ae78fc))

## [1.1.1](https://github.com/incubateur-ademe/scalingo-watcher/compare/v1.1.0...v1.1.1) (2026-10-30)


### Corrections

* **renovate:** suivre Metabase par github-tags, les releases ne portent pas les correctifs ([#25](https://github.com/incubateur-ademe/scalingo-watcher/issues/25)) ([a1eaacf](https://github.com/incubateur-ademe/scalingo-watcher/commit/a1eaacf6e1274b8f297497efe81cca2f26c49173))

## [1.1.0](https://github.com/incubateur-ademe/scalingo-watcher/compare/v1.0.5...v1.1.0) (2026-10-30)


### Nouveautés

* une app en pause est lue a chaque passage, jamais ecrite ([#23](https://github.com/incubateur-ademe/scalingo-watcher/issues/23)) ([627cab8](https://github.com/incubateur-ademe/scalingo-watcher/commit/627cab8f77ca2e0862520a7a5b116cb64e1b6c9f))


### Corrections

* **fgp:** scopes des blobs bornes app par app ([#22](https://github.com/incubateur-ademe/scalingo-watcher/issues/22)) ([7d00820](https://github.com/incubateur-ademe/scalingo-watcher/commit/7d00820f997c7acc6d050062926aad6bd7f53441))
* **init:** ecarter une app liee a son depot sans branche ([#21](https://github.com/incubateur-ademe/scalingo-watcher/issues/21)) ([ae17718](https://github.com/incubateur-ademe/scalingo-watcher/commit/ae1771823a8ea281ae981672e5836adb6ff61183))

## [1.0.5](https://github.com/incubateur-ademe/scalingo-watcher/compare/v1.0.4...v1.0.5) (2026-10-21)


### Corrections

* `defaults.policy` décide désormais de l'automerge des versions Metabase : `minor: pr` garde les correctifs en PR, `major: auto` fusionne seules les montées fonctionnelles. Sans politique, rien ne change. ([#19](https://github.com/incubateur-ademe/scalingo-watcher/issues/19)) ([57fcc7e](https://github.com/incubateur-ademe/scalingo-watcher/commit/57fcc7e59e06726db2f137975d96b0d7e6705b88))
* `--validate` refuse une politique que Renovate ne relit pas, écrite en style flow `{ minor: …, major: … }` par exemple : la réécrire en bloc.
* Renovate fait avancer les versions de l'outil citées dans la documentation et dans le `$schema` du manifeste.
* `fgp.md` : la génération manuelle des blobs échoue sur une erreur du proxy, au lieu d'écrire `undefined`.
* En local, le chemin du répertoire de sortie s'affiche.

## [1.0.4](https://github.com/incubateur-ademe/scalingo-watcher/compare/v1.0.3...v1.0.4) (2026-10-05)


### Corrections

* **signaler:** notification en TypeScript, message clair pour un parc sain ([#13](https://github.com/incubateur-ademe/scalingo-watcher/issues/13)) ([d8aaac9](https://github.com/incubateur-ademe/scalingo-watcher/commit/d8aaac9e364e1c01aa88f9b37b8e8aef13d74cab))

## [1.0.3](https://github.com/incubateur-ademe/scalingo-watcher/compare/v1.0.2...v1.0.3) (2026-10-05)


### Corrections

* ramener a un jour la quarantaine des mises a jour de l'outil ([#9](https://github.com/incubateur-ademe/scalingo-watcher/issues/9)) ([2b3f921](https://github.com/incubateur-ademe/scalingo-watcher/commit/2b3f9217bcaa8539f25ecd2c3d21090aa4c102eb))

## [1.0.2](https://github.com/incubateur-ademe/scalingo-watcher/compare/v1.0.1...v1.0.2) (2026-10-05)


### Corrections

* **deps:** bump pnpm/action-setup from 6.0.10 to 6.1.0 in /actions/setup in the actions group across 1 directory ([#6](https://github.com/incubateur-ademe/scalingo-watcher/issues/6)) ([793f2ec](https://github.com/incubateur-ademe/scalingo-watcher/commit/793f2ec7d1cd64dfa12100c91223f8773e1ebcad))
* **deps:** bump yaml from 2.9.0 to 2.9.1 in the production group ([#7](https://github.com/incubateur-ademe/scalingo-watcher/issues/7)) ([6a3d0df](https://github.com/incubateur-ademe/scalingo-watcher/commit/6a3d0dfd2bf71ed0012d641967f452cec703fa47))
* traiter les alertes de sécurité CodeQL et Dependabot ([#4](https://github.com/incubateur-ademe/scalingo-watcher/issues/4)) ([3cddf1e](https://github.com/incubateur-ademe/scalingo-watcher/commit/3cddf1e0ff567435c627740b5e35063bb510a187))

## [1.0.1](https://github.com/incubateur-ademe/scalingo-watcher/compare/v1.0.0...v1.0.1) (2026-10-05)


### Corrections

* mapper les secrets de l'environment dans les appelants du template ([#2](https://github.com/incubateur-ademe/scalingo-watcher/issues/2)) ([066ed88](https://github.com/incubateur-ademe/scalingo-watcher/commit/066ed88c83a78cf1467e8dcea203979a1138be60))

## 1.0.0 (2026-10-04)


### Nouveautés

* premiere version publique de scalingo-watcher ([6b68b91](https://github.com/incubateur-ademe/scalingo-watcher/commit/6b68b91a9954d0efca5d9932d725a36e699d9517))
