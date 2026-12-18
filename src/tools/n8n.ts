import type { ToolModule } from "./types.ts";

/**
 * n8n maintient plusieurs majeures en parallele, 1.123.x, 2.50.x et 3.x au
 * 2026-12-15, et publie des correctifs sur chacune : la ligne est la majeure.
 * Ses avis donnent une borne par ligne mineure maintenue, que judgeAdvisories
 * lit ligne par ligne.
 *
 * Les releases s'appellent `n8n@2.50.12`, a cote de tags glissants (`stable`,
 * `beta`, `v2`) qui ne sont pas des versions. Les prereleases portent un numero
 * de version ordinaire, 3.6.3 par exemple : seule la datasource github-releases
 * permet a Renovate de les reconnaitre.
 *
 * Aucun nom chez endoflife.date, qui ne suit pas n8n au 2026-12-15.
 *
 * N8N_VERSION est lue par betagouv/n8n-scalingo, qui installe le paquet npm de
 * cette version au build. Le depot amont de Scalingo installe le dist-tag
 * `stable`, une version que rien ne fixe.
 */
export default {
  env: "N8N_VERSION",
  name: "n8n",
  upstream: { repo: "n8n-io/n8n", line: 1, tagPrefix: "n8n@" },
  datasource: "github-releases",
  renovatePreset: "n8n",
} satisfies ToolModule;
