/**
 * Ce que le moteur sait d'un outil, la ou rien ne permet de le deriver.
 *
 * Le nom de la variable de version dit quel buildpack la lit, pas ou l'outil
 * publie ses releases ni comment il numerote ses versions. Un module ne porte
 * que des rapprochements verifies : un mauvais depot produirait un "a jour"
 * faux, ce qui est pire que "amont inconnu".
 *
 * Le champ tool.upstream du manifeste complete ou surcharge `upstream`, app
 * par app. Le reste ne se surcharge pas.
 */
export type ToolModule = {
  /** Variable lue par le buildpack, qui sert de cle au module. */
  env: `${string}_VERSION`;
  /** Nom affiche dans le rapport et les pull requests. */
  name: string;
  upstream: {
    /** Depot GitHub qui publie les releases, au format owner/name. */
    repo: string;
    /**
     * Nombre de composants de tete qui forment une ligne de versions. Une
     * version n'est comparee qu'aux releases de sa propre ligne.
     */
    line: number;
    /**
     * Nom de l'outil chez endoflife.date. Absent quand le rapprochement n'est
     * pas verifie : la veille de fin de vie se tait alors sur cet outil.
     */
    lifecycle?: string;
    /**
     * Ce qui precede la version dans le nom des releases, `n8n@` pour
     * `n8n@2.50.12`. Une release sans ce prefixe n'est pas une version de
     * l'outil : n8n publie aussi des tags glissants `stable` ou `v2`.
     */
    tagPrefix?: string;
  };
  /**
   * Datasource que init ecrit dans l'annotation Renovate du manifeste,
   * github-tags par defaut. github-releases est le seul moyen de tenir les
   * prereleases a l'ecart quand l'amont les numerote comme des versions
   * stables : Renovate les marque alors instables et ne les propose pas.
   */
  datasource?: "github-tags" | "github-releases";
  /**
   * Preset renovate/<preset>.json qui pose le versioning de l'outil et etend la
   * politique commune. Absent, Renovate suit les versions sans jamais fusionner
   * seul : la politique ne vaut que pour un versioning verifie.
   */
  renovatePreset?: string;
};
