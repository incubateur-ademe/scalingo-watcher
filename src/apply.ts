/**
 * Fait converger le parc Scalingo vers manifest.yaml, et consigne dans lock.json
 * ce qui s'est reellement passe.
 *
 *   node src/apply.ts --dry-run     plan, aucune ecriture
 *   node src/apply.ts --propose-db  avance d'un cran les bases pilotees, dans le manifeste
 *   node src/apply.ts --propose-security
 *                                   monte les versions que les avis de l'amont couvrent
 *   node src/apply.ts               applique
 *   node src/apply.ts --app alpha   restreint aux apps dont le nom contient alpha
 *   node src/apply.ts --rebuild --app alpha
 *                                   refait le build d'une app conforme, a l'identique
 *
 * Requiert SCALINGO_API_TOKEN.
 *
 *   node src/apply.ts --async      un passage puis rend la main, l'etat en vol dans le lock
 *   node src/apply.ts --resume     fait avancer ce qui est en vol, sans ouvrir de deploiement
 *
 * Deroulement pour chaque app ayant un ecart avec le manifest :
 *   sauvegarde de la base -> ecriture de la variable de version -> deploiement
 *   -> fenetre de garde -> ecriture du lock.
 *
 * Chaque etape est lancee puis relue au passage suivant, jamais attendue sur
 * place : l'etape en cours vit dans le lock. Sans --async, la commande enchaine
 * elle-meme les passages jusqu'a la fin du deploiement, comme avant.
 *
 * La premiere app effectivement deployee sert d'eclaireur : si elle echoue, la
 * vague s'arrete. Si elle est seulement interrompue, la suivante reprend le
 * role, et deux interruptions consecutives arretent la vague. Un echec
 * ulterieur met seulement l'app en quarantaine.
 */

import { readFileSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { isMap, isScalar, isSeq, parse, parseDocument, type Document, type ToStringOptions } from "yaml";
import { Ajv2020 } from "ajv/dist/2020.js";
import { accessModes, flagValue, outFile, readFgpFile, resolvePaths, shown, toolRef, type Fgp, type Paths } from "./options.ts";
import { deniedByProxy, REGENERATE_HINT } from "./fgp-scopes.ts";
import { parseBuildpackRef, readBuildpackLines, readRuntimes, type Runtime } from "./build-log.ts";
import {
  cmpJdk,
  forecastJdk,
  inventoryTarget,
  JVM_COMMON,
  upstreamLag,
  type Fetched,
  type JdkForecast,
} from "./buildpacks/jvm-common.ts";
import {
  advisoriesFor,
  cmpVersion,
  compareLines,
  judgeAdvisories,
  judgeLifecycle,
  lifecycleDue,
  lifecycleFor,
  parseSemver,
  pinnedVersion,
  toolName,
  tagOfVersion,
  upstreamOf,
  versionInRange,
  versionOfTag,
  type AdvisoryHit,
  type AdvisoryVerdict,
  type LifecycleVerdict,
  type Range,
  type ToolDeclaration,
  type Upstream,
} from "./upstream.ts";

type Policy = { minor?: "auto" | "pr"; major?: "auto" | "pr" };
type Backup = "required" | "not-available";
type Settle = { window: number };

type AppEntry = {
  app: string;
  region: string;
  paused?: boolean;
  database?: { version: string; major?: "hold" | "allowed" };
  backup?: Backup;
  settle?: Settle;
  source: { repo: string; branch: string; sha: string };
  tool: ToolDeclaration & { version: string };
};

/** Ce qui designe une app sur Scalingo, avant meme qu'elle figure au manifeste. */
export type AppRef = Pick<AppEntry, "app" | "region">;

type Manifest = { defaults: { policy?: Policy; backup?: Backup; settle?: Settle }; apps: AppEntry[] };

type Target = { sha: string; version: string };

type LockEntry = {
  // Pas de branche ici : ce qui est deploye est un commit. La branche est une
  // intention, elle appartient au manifeste. Le depot reste, lui, parce qu'un
  // sha seul est ambigu entre deux depots et que le parc en a deux.
  source: { repo: string; sha: string };
  // version null = l'app n'a pas la variable, donc sa version est resolue au
  // build. Y ecrire la cible du manifeste la ferait passer pour conforme.
  tool: { env: string; version: string | null };
  buildpacks: Array<{ repo: string; ref: string | null }>;
  deployment: { id: string; status: string; at: string } | null;
  /**
   * Ce que le dernier build reussi a installe : la pile, lue sur le deploiement,
   * et les runtimes, lus dans son journal, null quand le journal n'a pas pu
   * etre lu. Absent tant qu'aucun build reussi n'a ete releve.
   *
   * Un build rate n'y entre jamais : Scalingo garde alors les conteneurs
   * precedents, alors que son journal annonce deja le nouveau JDK et que son
   * deploiement porte deja la nouvelle pile. Les consigner ferait passer pour a
   * jour une app qui tourne l'ancien build.
   *
   * `version` est la version de l'outil avec laquelle ce build a ete fait. Un
   * rebuild sans sauvegarde n'est legitime que si elle vaut la cible : sinon il
   * construirait une version que l'app n'a jamais servie. Exacte quand le moteur
   * a conclu le build, lue sur la variable quand le releve l'a decouvert, null
   * quand rien ne la dit.
   */
  build?: { deployment: string; version: string | null; stack: string | null; runtimes: Runtime[] | null };
  backup: { id: string; at: string } | null;
  /**
   * `rebuild` marque une quarantaine qui suspend les rebuilds par age de tout le
   * parc : celle d'un build refait a l'identique qui a echoue, ou dont le verdict
   * s'est perdu. La marque survit a une montee ratee de la meme app : seul un
   * deploiement reussi prouve que la chaine de build fonctionne de nouveau.
   */
  quarantine: { target: Target; reason: string; at: string; deploymentId: string | null; rebuild?: true } | null;
  inflight?: Inflight | null;
};

/**
 * Operation lancee sur une app et pas encore conclue. Le passage qui l'a lancee
 * a pu rendre la main : seul le lock garde la trace de ce qu'il faut relire.
 *
 * `since` date le debut de l'etape en cours, pour borner l'attente. `rollout`
 * rattache l'operation au deploiement qui l'a lancee : un eclaireur n'a de
 * verdict que pour le sien. `async` fige le mode du passage qui l'a lancee : sa
 * borne d'attente est la sienne, quel que soit le passage qui la relit.
 * `rebuild` dit que l'operation refait le build en service : le passage qui la
 * conclut, peut-etre un autre processus, doit le savoir pour la juger.
 */
type Inflight = {
  target: Target;
  step: "backup" | "deploy";
  since: string;
  rollout: string;
  async: boolean;
  backups: Array<{ addon: string; id: string }>;
  deployment: { id: string; at: string } | null;
  rebuild?: true;
};

/**
 * Deploiement en cours sur le parc : ce qu'un passage unique faisait de bout en
 * bout, etale sur autant de passages qu'il faut.
 *
 * Seul un passage ordinaire en ouvre un, jamais une reprise : un echec de
 * l'eclaireur ne doit pas se rejouer sur l'app suivante a chaque ping, mais au
 * passage ordinaire suivant, comme avant. `fingerprint` resume les cibles et la
 * portee au moment de l'ouverture : un manifeste qui change en ouvre un autre,
 * avec son propre eclaireur. `settled` retient les apps deja traitees, qu'un
 * passage ulterieur ne doit pas relancer. `notes` garde ce qui n'a pas abouti :
 * une reprise ne reecrit pas le tableau de bord, et l'interruption qu'elle
 * constate doit encore y figurer a la fermeture.
 *
 * `rebuild` porte l'option `--rebuild` comme `force` porte `--force`.
 * `rebuildPassed` dit qu'un rebuild a reussi dans ce deploiement : la chaine de
 * build est saine, les rebuilds suivants peuvent partir de front. Il ne vaut
 * pas eclaireur pour une montee, dont la cible n'a pas ete essayee.
 */
type Rollout = {
  id: string;
  fingerprint: string;
  filter: string | null;
  force: boolean;
  rebuild?: true;
  scout: string | null;
  scoutPassed: boolean;
  interruptedScouts: number;
  stopped: string | null;
  settled: string[];
  rebuildPassed?: true;
  notes?: Array<{ key: string; detail: string }>;
};

// generatedAt date le dernier changement d'etat, pas la derniere verification :
// une reconciliation qui ne constate rien ne doit pas produire de diff. Sinon le
// cron bidouillait un horodatage toutes les deux heures et le depot se
// remplissait de commits vides de sens.
type Lock = { version: number; generatedAt: string | null; apps: Record<string, LockEntry>; rollout?: Rollout | null };

const DEPLOY_TIMEOUT_MS = 20 * 60 * 1000;
const BACKUP_TIMEOUT_MS = 30 * 60 * 1000;
// En --async, attendre ne coute plus de minutes de CI : les bornes ne servent
// plus qu'a ne pas laisser une app en vol pour toujours. Le 2026-11-18, des
// sauvegardes sont restees en `scheduled` pres de deux heures cote Scalingo.
const DEPLOY_ASYNC_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const BACKUP_ASYNC_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const SETTLE_ASYNC_TOLERANCE_MS = 24 * 60 * 60 * 1000;
const POLL_INTERVAL_MS = 10_000;
// Fenetre de garde d'une app qui n'en declare aucune. Le 2026-11-04, Metabase a
// refuse de demarrer sur une base deja migree par une version superieure, en
// boucle, sur un parc qui ne declarait pas de fenetre : le lock a consigne la
// cible et la vague a continue. Deux minutes couvrent le premier crash d'un
// demarrage qui echoue sur sa base, pas une migration longue, qui reste a
// declarer.
const DEFAULT_SETTLE_WINDOW = 120;
const STARTUP_TIMEOUT_MS = 5 * 60_000;
// Passe deux interruptions, ce n'est plus une app qui est en cause mais l'acces
// a Scalingo. Continuer brulerait le delai d'attente de chacune des suivantes
// pour le redecouvrir, sous un verrou que la reconciliation suivante attend.
const MAX_INTERRUPTED_SCOUTS = 2;
// Au-dela, on empile les builds et les sauvegardes simultanees sur une infra
// qu'on ne maitrise pas. Trois suffit a diviser le temps d'une vague par trois.
// L'en-tete du tableau de bord du preset renovate/base l'annonce en toutes
// lettres : le changer ici demande de le changer la-bas.
const DEPLOY_CONCURRENCY = 3;
const INCIDENT_FILE = "incident.md";
const PROPOSAL_FILE = "db-proposal.json";
const SECURITY_PROPOSAL_FILE = "security-proposal.json";
const PR_TITLE_FILE = "pr-title.txt";
const PR_BODY_FILE = "pr-body.md";
// Une montee de base est plus lente qu'un deploiement et depend de sa taille.
const DB_UPGRADE_TIMEOUT_MS = 30 * 60_000;

// Un rapport qui se contente de compter les echecs oblige a ouvrir les
// journaux pour savoir lesquels. On retient la raison au passage.
const problems: Array<{ key: string; detail: string }> = [];
const note = (key: string, detail: string) => problems.push({ key, detail });

// Une echeance n'est pas une panne : elle doit remonter sans faire echouer la
// convergence, sinon le parc resterait rouge des mois durant sans rien qui
// cloche aujourd'hui.
const warnings: Array<{ key: string; detail: string }> = [];
const warn = (key: string, detail: string) => warnings.push({ key, detail });

// Une faille exploitee passe avant le reste dans le rapport, mais ne fait pas
// echouer l'execution : il n'existe pas toujours de version corrigee le jour ou
// on l'apprend, et un parc rouge en permanence cesse d'etre lu.
const security: Array<{ key: string; detail: string }> = [];
const observedDatabases = new Map<string, { version: string; nextVersion: string | null; engine: string | null }>();
const alert = (key: string, detail: string) => security.push({ key, detail });

/**
 * Ce que l'amont dit de la version en service de chaque application.
 *
 * `missing` porte la raison quand il n'y a pas de verdict : des avis illisibles
 * et une version illisible ne disent pas la meme chose, et aucun des deux ne dit
 * "indemne". Un silence sans cause se confondrait avec une absence de faille.
 */
type AppAdvisories = {
  version: string;
  repo: string;
  verdict: AdvisoryVerdict | null;
  missing: string | null;
  paused: boolean;
};
const observedAdvisories = new Map<string, AppAdvisories>();

/**
 * Ce que la source de fin de vie dit de la ligne en service de chaque
 * application.
 *
 * `missing` porte la raison quand il n'y a pas de verdict, comme pour les avis :
 * une source illisible, une version qu'on ne sait pas lire et une version
 * qu'aucune ligne ne porte sont trois ignorances distinctes, et les dire sous la
 * meme phrase en rendrait deux fausses.
 */
type AppLifecycle = {
  version: string;
  product: string;
  verdict: LifecycleVerdict | null;
  missing: string | null;
};
const observedLifecycle = new Map<string, AppLifecycle>();

// Comme pour les avis : un outil dont aucune ligne n'approche de sa fin et un
// releve en panne rendent le meme silence. Le decompte les separe.
const lifecycleRead = new Map<string, number>();
const lifecycleUnread = new Set<string>();

/**
 * Applications dont la version en service tombe sous un avis qu'une montee
 * referme, et sur lesquelles cette montee peut avoir lieu. Elles seules passent
 * dans ce qui demande une intervention : voir checkAdvisories.
 *
 * Une app en pause n'en fait jamais partie. Rien n'y est deploye et
 * --propose-security l'ecarte, donc le rapport designerait une pull request qui
 * ne sera jamais ouverte, et le marqueur d'etat resterait leve sur une faille
 * que personne ne peut refermer depuis le watcher. Elle reste constatee au
 * tableau, comme la montee de base d'une app en pause.
 */
const fixableAdvisories = () => [...observedAdvisories].filter(([, a]) => a.verdict?.fix && !a.paused);

/**
 * Deux transports possibles vers Scalingo.
 *
 * Par le proxy fine-grained : le depot ne detient qu'une cle, et chaque blob
 * borne ce qu'elle autorise a une methode et un chemin. Le proxy renouvelle
 * lui-meme le jeton porteur et, pour les sauvegardes, obtient le jeton d'addon
 * qui ne vit qu'une heure. C'est le chemin normal.
 *
 * En direct avec un jeton de compte : tout le pouvoir du compte, sans borne.
 * Garde comme depannage et pour un usage local sans proxy.
 */
let fgp: Fgp | null = null;
let fgpKey = "";

function loadFgp(file: string): void {
  fgpKey = process.env.FGP_KEY ?? "";
  if (fgpKey) fgp = readFgpFile(file);
}

export const apiHost = (region: string) => (fgp ? fgp.url : `https://api.${region}.scalingo.com`);
const dbApiHost = (region: string) => (fgp ? fgp.url : `https://db-api.${region}.scalingo.com`);

function fgpHeaders(blob: string | undefined): Record<string, string> {
  if (!fgp || !blob) return {};
  return { "X-FGP-Key": fgpKey, "X-FGP-Blob": blob };
}

const argv = process.argv.slice(2);
const OPT = {
  dryRun: argv.includes("--dry-run"),
  adopt: argv.includes("--adopt"),
  reconcile: argv.includes("--reconcile"),
  prune: argv.includes("--prune"),
  force: argv.includes("--force"),
  rebuild: argv.includes("--rebuild"),
  proposeDb: argv.includes("--propose-db"),
  proposeSecurity: argv.includes("--propose-security"),
  validateOnly: argv.includes("--validate"),
  async: argv.includes("--async"),
  resume: argv.includes("--resume"),
  // Lu en tete de main(), comme les chemins : le module est aussi importe par
  // d'autres commandes, dont les options ne le concernent pas.
  appFilter: null as string | null,
};

// Resolus en tete de main() : une option mal formee y devient un message
// d'erreur, la ou au chargement du module elle sortirait en trace de pile.
let paths: Paths;

const log = (...a: unknown[]) => console.log(...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Duree en clair, pour les messages. */
export function elapsed(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60000);
  if (min < 1) return "moins d'une minute";
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${min % 60} min`;
}

/** Duree ecoulee depuis un horodatage ISO. */
export function elapsedSince(iso: string, now = Date.now()): string {
  const started = Date.parse(iso);
  if (Number.isNaN(started) || Number.isNaN(now)) return "date illisible";
  return elapsed(now - started);
}

// ---------------------------------------------------------------- http

async function req<T>(url: string, token: string, init: RequestInit = {}): Promise<T> {
  if (fgp && url.startsWith(fgp.url) && !("X-FGP-Key" in (init.headers ?? {}))) {
    throw new Error(
      `appel au proxy sans sa cle sur ${url} : passer par reqApi(), ou joindre fgpHeaders() au besoin`,
    );
  }
  const res = await fetch(url, {
    ...init,
    headers: {
      // Derriere le proxy, c'est lui qui pose l'entete d'authentification vers
      // Scalingo ; celle du client est de toute facon retiree avant transmission.
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const outOfScope = deniedByProxy(res, body);
    // Le message reste la seule chose que la plupart des appelants lisent, mais
    // un refus se distingue parfois d'un autre par son corps seul : Scalingo ne
    // rend aucun code d'erreur sur les sauvegardes concurrentes.
    throw Object.assign(
      new Error(
        outOfScope
          ? `refus du proxy sur ${init.method ?? "GET"} ${url} : ${REGENERATE_HINT}`
          : `${res.status} ${res.statusText} sur ${init.method ?? "GET"} ${url}${body ? ` :: ${body.slice(0, 300)}` : ""}`,
      ),
      { status: res.status, body, outOfScope },
    );
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

/**
 * Le jeton porteur rendu par l'echange vaut une heure. Une vague qui depasse
 * cette duree voyait ses derniers appels rejetes en 401, alors meme que le
 * deploiement avait reussi cote Scalingo. On reechange avant l'echeance plutot
 * que de reagir au refus.
 */
const BEARER_TTL_MS = 50 * 60 * 1000;
let apiTokenRaw = "";
let bearerCache: { value: string; at: number } | null = null;

async function bearerToken(): Promise<string> {
  if (!apiTokenRaw) return "";
  if (bearerCache && Date.now() - bearerCache.at < BEARER_TTL_MS) return bearerCache.value;
  const value = await exchangeToken(apiTokenRaw);
  bearerCache = { value, at: Date.now() };
  return value;
}

/** Appel a l'API Scalingo, avec un jeton toujours frais. */
export async function reqApi<T>(url: string, region: string, init: RequestInit = {}): Promise<T> {
  if (fgp) {
    return req<T>(url, "", { ...init, headers: { ...(init.headers ?? {}), ...fgpHeaders(fgp.api[region]) } });
  }
  return req<T>(url, await bearerToken(), init);
}

/**
 * Ouvre l'acces a Scalingo pour une commande qui ne passe pas par main(), avec
 * les memes regles : le proxy si FGP_KEY et le fichier de blobs sont la, le
 * jeton de compte sinon. Faux si ni l'un ni l'autre.
 */
export function openAccess(resolved: Paths): boolean {
  paths = resolved;
  loadFgp(paths.fgp);
  apiTokenRaw = process.env.SCALINGO_API_TOKEN ?? "";
  return Boolean(fgp || apiTokenRaw);
}

/** URL du proxy quand l'acces passe par lui, null en direct. */
export const proxyUrl = () => fgp?.url ?? null;

/**
 * Identifiant du compte qui porte l'acces, ou la raison pour laquelle il est
 * illisible. Derriere le proxy, chaque blob vise l'hote d'API d'une region :
 * auth.scalingo.com n'y est pas joignable.
 */
export async function currentAccount(): Promise<{ id: string } | { unreadable: string }> {
  if (fgp) return { unreadable: "derriere le proxy, auth.scalingo.com n'est pas joignable" };
  try {
    const { user } = await req<{ user: { id: string } }>("https://auth.scalingo.com/v1/users/self", await bearerToken());
    if (!user?.id) return { unreadable: "reponse sans user.id" };
    return { id: user.id };
  } catch (e) {
    return { unreadable: (e as Error).message.slice(0, 160) };
  }
}

/** Proprietaire d'une app, tel que Scalingo le rend sur l'app. */
export async function appOwner(ref: AppRef): Promise<{ id: string; username: string }> {
  const { app } = await reqApi<{ app?: { owner?: { id?: string; username?: string } } }>(
    `${apiHost(ref.region)}/v1/apps/${ref.app}`,
    ref.region,
  );
  const owner = app?.owner;
  if (!owner?.id) throw new Error("reponse sans proprietaire");
  return { id: owner.id, username: owner.username ?? owner.id };
}

async function exchangeToken(apiToken: string): Promise<string> {
  const basic = Buffer.from(`:${apiToken}`).toString("base64");
  const res = await fetch("https://auth.scalingo.com/v1/tokens/exchange", {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`echange de token refuse : ${res.status} ${res.statusText}`);
  const body = (await res.json()) as { token?: string };
  if (!body.token) throw new Error("echange de token : reponse sans champ 'token'");
  return body.token;
}

// ---------------------------------------------------------------- variables

/**
 * L'API ne redemarre pas l'app quand une variable change, contrairement au
 * dashboard et a la CLI. On peut donc poser la valeur puis declencher le build
 * sans cycle de redemarrage intermediaire.
 *
 * Volontairement en creation/modification unitaire plutot qu'en mise a jour
 * groupee : le bulk remplace le jeu de variables, ce qui effacerait tout le
 * reste de l'environnement de l'app.
 */
async function setVariable(
  entry: AppEntry,
  name: string,
  value: string,
): Promise<"created" | "updated" | "unchanged"> {
  const base = `${apiHost(entry.region)}/v1/apps/${entry.app}/variables`;
  const { variables } = await reqApi<{
    variables: Array<{ id: string; name: string; value: string }>;
  }>(base, entry.region);
  const existing = variables.find((v) => v.name === name);

  if (existing && existing.value === value) return "unchanged";

  if (existing) {
    await reqApi(`${base}/${existing.id}`, entry.region, {
      method: "PATCH",
      body: JSON.stringify({ variable: { name, value } }),
    });
    return "updated";
  }
  await reqApi(base, entry.region, {
    method: "POST",
    body: JSON.stringify({ variable: { name, value } }),
  });
  return "created";
}

// ---------------------------------------------------------------- sauvegarde

/**
 * Identifiants d'acces a db-api. Le jeton d'addon ne vit qu'une heure : derriere
 * le proxy, le mode scalingo-addon l'obtient et le renouvelle lui-meme, donc le
 * watcher ne le voit jamais. En direct, il faut le demander avant chaque usage.
 */
async function dbAuthFor(
  entry: AppRef,
  addonId: string,
): Promise<{ token: string; headers: Record<string, string> }> {
  if (fgp) {
    const blob = fgp.backup[keyOf(entry)];
    if (!blob) throw new Error(`aucun blob de sauvegarde declare pour ${keyOf(entry)} dans ${shown(paths.fgp)}`);
    return { token: "", headers: fgpHeaders(blob) };
  }
  const { addon } = await reqApi<{ addon: { token: string } }>(
    `${apiHost(entry.region)}/v1/apps/${entry.app}/addons/${addonId}/token`,
    entry.region,
    { method: "POST" },
  );
  return { token: addon.token, headers: {} };
}

export async function findDatabaseAddons(entry: AppRef) {
  const { addons } = await reqApi<{
    addons: Array<{ id: string; addon_provider: { id: string; name: string } }>;
  }>(`${apiHost(entry.region)}/v1/apps/${entry.app}/addons`, entry.region);
  return addons.filter((a) =>
    /postgres|mysql|mongo|redis/i.test(a.addon_provider?.id ?? a.addon_provider?.name ?? ""),
  );
}

async function startBackups(
  entry: AppEntry,
  emit: (line: string) => void = () => {},
): Promise<Array<{ addon: string; id: string }>> {
  const addons = await findDatabaseAddons(entry);
  if (addons.length === 0) throw new Error("aucun addon de base de donnees trouve alors que backup=required");

  // Une app peut avoir plusieurs bases ; n'en sauvegarder qu'une donnerait un
  // filet partiel tout en affichant un succes.
  const started: Array<{ addon: string; id: string }> = [];
  for (const addon of addons) started.push({ addon: addon.id, id: await beginBackup(entry, addon.id, emit) });
  return started;
}

/**
 * Signale qu'une version plus recente de la base existe, sans jamais l'appliquer.
 *
 * Contrairement aux stacks, Scalingo n'expose aucune date de fin de vie pour les
 * versions de bases : `next_version_id` dit seulement qu'une montee est
 * disponible. Le constat est donc « il existe plus recent », pas « celle-ci
 * expire le tant », et il n'appelle aucune urgence.
 *
 * Une montee de base est de toute facon une operation a part : elle coupe le
 * service, ne se retourne pas, et se decide avec l'equipe qui exploite la base.
 * Le watcher la signale, il ne la declenche pas.
 */
export async function readDatabaseVersion(
  entry: AppRef,
  addonId: string,
): Promise<{ version: string; upgradable: boolean } | null> {
  try {
    const auth = await dbAuthFor(entry, addonId);
    const db = await req<{
      database: { readable_version: string; next_version_id: string | null; status: string };
    }>(`${dbApiHost(entry.region)}/api/databases/${addonId}`, auth.token, { headers: auth.headers });
    return {
      version: db.database.readable_version,
      upgradable: Boolean(db.database.next_version_id),
    };
  } catch {
    return null;
  }
}

/** Statuts qu'une sauvegarde traverse avant d'etre conclue. */
const BACKUP_IN_FLIGHT = /^(scheduled|queued|pending|creating|running)$/;

export async function backupAddon(
  entry: AppEntry,
  addonId: string,
  emit: (line: string) => void = () => {},
  // Delais ouverts pour que l'abandon soit exerce sans attendre une demi-heure.
  { timeoutMs = BACKUP_TIMEOUT_MS, pollMs = POLL_INTERVAL_MS } = {},
): Promise<{ id: string; at: string }> {
  const auth = await dbAuthFor(entry, addonId);
  const id = await beginBackup(entry, addonId, emit, auth);

  // Ce qui a ete lu, et rien de plus : la boucle ne distingue pas une
  // sauvegarde qui progresse d'une entree absente de la liste ou d'un statut
  // hors du jeu connu. Les 8 et 9 novembre 2026, trois passages ont annonce
  // « toujours en cours » sur des sauvegardes que la plateforme donnait
  // terminees, et le message ne laissait aucune prise pour trancher.
  const start = Date.now();
  const deadline = start + timeoutMs;
  let reads = 0;
  for (;;) {
    const b = await readBackup(entry, addonId, id, auth);
    reads++;
    if (b?.status === "done") return { id, at: b.created_at };
    if (b?.status === "error") throw new Error(`sauvegarde ${id} en erreur`);
    if (Date.now() > deadline) {
      const seen = b ? `${b.status}, en vol depuis ${elapsedSince(b.created_at)}` : "absente de la liste";
      throw new Error(
        `sauvegarde ${id} non conclue apres ${elapsed(Date.now() - start)}, statut relu ${reads} fois, dernier : ${seen}`,
      );
    }
    await sleep(pollMs);
  }
}

type BackupRow = { id: string; status: string; created_at: string };

type DbAuth = { token: string; headers: Record<string, string> };

async function listBackups(entry: AppRef, addonId: string, auth?: DbAuth): Promise<BackupRow[]> {
  const dbAuth = auth ?? (await dbAuthFor(entry, addonId));
  const { database_backups } = await req<{ database_backups: BackupRow[] }>(
    `${dbApiHost(entry.region)}/api/databases/${addonId}/backups`,
    dbAuth.token,
    { headers: dbAuth.headers },
  );
  return database_backups;
}

/** Une sauvegarde telle que la liste la rend, ou null si elle n'y figure pas. */
async function readBackup(entry: AppRef, addonId: string, id: string, auth?: DbAuth): Promise<BackupRow | null> {
  return (await listBackups(entry, addonId, auth)).find((x) => x.id === id) ?? null;
}

/**
 * Demande une sauvegarde, ou se rattache a celle qui tourne deja, et rend son
 * identifiant sans attendre qu'elle se conclue.
 */
async function beginBackup(
  entry: AppEntry,
  addonId: string,
  emit: (line: string) => void = () => {},
  auth?: DbAuth,
): Promise<string> {
  const backupsUrl = `${dbApiHost(entry.region)}/api/databases/${addonId}/backups`;

  const dbAuth = auth ?? (await dbAuthFor(entry, addonId));
  const dbToken = dbAuth.token;

  const listed = async () => {
    const { database_backups } = await req<{ database_backups: BackupRow[] }>(backupsUrl, dbToken, {
      headers: dbAuth.headers,
    });
    return database_backups;
  };
  const inFlight = (backups: BackupRow[]) => backups.find((b) => BACKUP_IN_FLIGHT.test(b.status)) ?? null;

  // L'age de la sauvegarde adoptee est le premier chiffre qui dit si l'attente
  // a un sens : une sauvegarde en vol depuis des heures n'aboutira pas dans la
  // demi-heure qui vient.
  const attach = (b: { id: string; created_at: string }) => {
    emit(`    sauvegarde ${b.id} deja en cours depuis ${elapsedSince(b.created_at)}, rattachement`);
    return b.id;
  };

  // Se rattacher a une sauvegarde deja lancee plutot que d'en demander une
  // seconde, que db-api refuserait de toute facon.
  //
  // Le 2026-09-23, une sauvegarde de 40 Mo a mis plus d'une heure cote
  // Scalingo, et chaque passage qui en redemandait une prenait un 400 et
  // echouait en quelques secondes : le blocage se reconduisait. Le lock garde
  // desormais l'identifiant en vol, mais un passage parti d'un lock perime, ou
  // une sauvegarde periodique de la plateforme, retombent encore ici.
  const requestBackup = async (): Promise<string> => {
    try {
      const created = await req<{ database_backup: { id: string } }>(backupsUrl, dbToken, {
        method: "POST",
        headers: dbAuth.headers,
      });
      return created.database_backup.id;
    } catch (e) {
      // Une sauvegarde a pu demarrer entre le releve et la demande, la
      // plateforme en lancant elle-meme periodiquement. Le refus ne porte aucun
      // code, seul son corps le distingue d'un autre 400.
      const refusal = e as Error & { status?: number; body?: string };
      if (refusal.status !== 400 || !/a backup is running/i.test(refusal.body ?? "")) throw e;
      // Pas BACKUP_IN_FLIGHT ici : db-api vient d'affirmer qu'une sauvegarde
      // tourne, un statut qu'on n'aurait pas prevu ne doit pas le contredire.
      // La selection s'aligne sur la relecture, qui raisonne a l'envers.
      const concurrent = (await listed()).find((b) => b.status !== "done" && b.status !== "error");
      if (!concurrent) throw e;
      return attach(concurrent);
    }
  };

  const existing = inFlight(await listed());
  const id = existing ? attach(existing) : await requestBackup();
  return id;
}

// ---------------------------------------------------------------- deploiement

const TERMINAL = /^(success|build-error|crashed-error|timeout-error|hook-error|aborted)$/;

type DeploymentState = {
  id: string;
  status: string;
  created_at: string;
  finished_at?: string | null;
  stack_base_image?: string;
};

/** Lance le deploiement de la cible et rend son identifiant, sans l'attendre. */
async function startDeploy(entry: AppEntry, target: Target): Promise<{ id: string; at: string }> {
  const sourceUrl = `https://github.com/${entry.source.repo}/archive/${target.sha}.tar.gz`;
  const { deployment: made } = await reqApi<{ deployment: { id: string; created_at?: string } }>(
    `${apiHost(entry.region)}/v1/apps/${entry.app}/deployments`,
    entry.region,
    {
      method: "POST",
      body: JSON.stringify({
        deployment: { git_ref: target.sha, source_url: sourceUrl },
      }),
    },
  );
  return { id: made.id, at: made.created_at ?? new Date().toISOString() };
}

async function readDeployment(entry: AppEntry, id: string): Promise<DeploymentState> {
  const { deployment } = await reqApi<{ deployment: DeploymentState }>(
    `${apiHost(entry.region)}/v1/apps/${entry.app}/deployments/${id}`,
    entry.region,
  );
  return deployment;
}

// ---------------------------------------------------------------- fenetre de garde
//
// Un statut terminal reussi ne veut pas dire que l'outil tourne. Scalingo
// conclut un deploiement des que le conteneur ecoute son port. Metabase ouvre
// Jetty avant de migrer sa base : le port repond en quelques secondes, le
// deploiement est marque reussi, puis la migration tourne, et un echec la fait
// sortir en code 1. D'ici la, le lock porte deja "deployed" et l'eclaireur a
// donne son feu vert aux suivantes, qui partent a trois de front.
//
// La fenetre de garde relit donc les evenements de l'app sur le temps declare
// apres la fin du deploiement, a la recherche d'un redemarrage que personne n'a
// demande. Elle se lit apres coup, au premier passage qui suit la fin de la
// fenetre : les evenements et la fin du deploiement portent tous deux
// l'horloge de la plateforme, et le passage qui conclut peut venir des heures
// plus tard sans que la garde perde quoi que ce soit.
//
// Deux chemins ecartes. Une sonde sur l'app elle-meme : derriere un
// oauth2-proxy, c'est le wrapper qui prend $PORT, et sa disponibilite ne dit
// plus rien de l'outil deploye. Une lecture des journaux applicatifs : leur URL
// vit sur un autre hote que l'API, donc hors de portee d'un blob du proxy, elle
// porte son jeton en clair, et la plateforme jette des lignes au-dela de son
// debit d'ingestion, ce qui rendrait un marqueur absent indiscernable d'un echec.
//
// Ce que la fenetre prouve est borne, et il faut le dire : non pas que l'outil a
// fini de demarrer, mais qu'il n'est pas tombe dans le temps qu'on lui a laisse.
//
// Elle s'applique d'office, DEFAULT_SETTLE_WINDOW a defaut de declaration, et se
// conclut sur l'etat des conteneurs : chacun doit etre `running`, dans un delai
// borne apres la fenetre. Le statut de l'app ne suffit pas pour ca, il vaut
// `running` des qu'un seul conteneur tourne. Une fenetre declaree nulle ne
// retire que l'attente, pas ce dernier controle.
//
// L'etat des conteneurs est celui du moment ou le passage conclut. Relu des
// heures plus tard, faute de ping, il peut porter une panne posterieure a la
// fenetre : elle est alors attribuee au deploiement. Les evenements, eux, ne
// comptent que dans la fenetre et le delai de demarrage qui la suit.

const CRASH_EVENTS = new Set(["crash", "repeated_crash"]);
const BROKEN = new Set(["crashed", "stopped"]);
type AppEvent = { id: string; type: string; created_at?: string; type_data?: { reason?: string } };
type Container = { type: string; type_index?: number; state: string; created_at?: string; deleted_at?: string | null };

// Ecart tolere entre l'horloge du runner et celle de la plateforme : la fin de
// la fenetre se lit sur la seconde, le passage qui conclut sur la premiere.
const CLOCK_MARGIN_MS = 15_000;
const EVENTS_PAGE = 100;
const EVENTS_MAX_PAGES = 10;

/** Fenetre de garde d'une app : la sienne, sinon celle des defauts, sinon celle du moteur. */
export const settleOf = (entry: Pick<AppEntry, "settle">, defaults: Manifest["defaults"]): Settle =>
  entry.settle ?? defaults.settle ?? { window: DEFAULT_SETTLE_WINDOW };

/** Vrai pour un evenement qui dit que l'app est tombee, et non qu'on l'a touchee. */
const unexpectedRestart = (e: AppEvent) =>
  CRASH_EVENTS.has(e.type) || (e.type === "restart" && e.type_data?.reason === "unexpected_failure");

/**
 * Evenements de l'app, du plus recent au plus ancien, jusqu'a depasser `since`.
 * Une boucle de crash remplit vite une page : s'arreter a la premiere aurait
 * laisse passer le crash qui l'a ouverte.
 */
async function readEventsSince(entry: AppEntry, since: string): Promise<AppEvent[]> {
  const from = Date.parse(since);
  const out: AppEvent[] = [];
  for (let page = 1; page <= EVENTS_MAX_PAGES; page++) {
    const { events } = await reqApi<{ events?: AppEvent[] }>(
      `${apiHost(entry.region)}/v1/apps/${entry.app}/events?per_page=${EVENTS_PAGE}&page=${page}`,
      entry.region,
    );
    // Une forme inattendue doit se dire : une liste vide ferait passer la fenetre
    // pour une surveillance alors qu'elle ne regarderait rien.
    if (!Array.isArray(events)) throw new Error(`reponse sans liste d'evenements sur ${keyOf(entry)}`);
    out.push(...events);
    const oldest = events.at(-1)?.created_at;
    if (events.length < EVENTS_PAGE || (oldest && Date.parse(oldest) < from)) return out;
  }
  throw new Error(`plus de ${EVENTS_MAX_PAGES * EVENTS_PAGE} evenements depuis ${since} sur ${keyOf(entry)}, fenetre de garde illisible`);
}

/**
 * Conteneurs de la formation en service. `/containers` ne rend que la formation
 * declaree, sans etat : c'est `/ps` qui dit ce qui tourne. Les one-off, une
 * console ouverte par quelqu'un, ne disent rien de l'app. Un conteneur supprime,
 * ou cree avant `since`, est celui de la version d'avant qui s'eteint.
 */
async function readContainers(entry: AppEntry, since: string | null): Promise<Container[]> {
  const { containers } = await reqApi<{ containers?: Container[] }>(
    `${apiHost(entry.region)}/v1/apps/${entry.app}/ps`,
    entry.region,
  );
  if (!Array.isArray(containers)) throw new Error(`reponse sans liste de conteneurs sur ${keyOf(entry)}`);
  const before = (c: Container) => since !== null && !!c.created_at && Date.parse(c.created_at) < Date.parse(since);
  return containers.filter((c) => !c.deleted_at && c.type !== "one-off" && !before(c));
}

const containerName = (c: Container) => `${c.type}-${c.type_index ?? "?"}`;

type SettleVerdict = { waiting: string } | { failure: string | null };

/**
 * Verdict de la fenetre de garde d'un deploiement reussi : `failure` porte la
 * raison de le refuser, ou null s'il tient. `waiting` tant que la fenetre court,
 * ou que les conteneurs demarrent encore dans le delai qu'on leur laisse.
 *
 * Une lecture impossible leve plutot que de rendre un echec : le moteur
 * distingue le rejet, qui met en quarantaine, de l'interruption, qui laisse le
 * lock en l'etat. C'est par la qu'arrive le refus du proxy quand fgp.json
 * precede ce champ, et son message renvoie a la regeneration des blobs.
 */
async function settleVerdict(
  entry: AppEntry,
  window: number,
  dep: { created_at: string; finished_at: string },
  now = Date.now(),
): Promise<SettleVerdict> {
  const end = Date.parse(dep.finished_at);
  const windowEnd = end + window * 1000;
  if (now < windowEnd + CLOCK_MARGIN_MS) {
    return { waiting: `fenetre de garde jusqu'a ${new Date(windowEnd).toISOString().slice(11, 19)} UTC` };
  }
  const startupEnd = windowEnd + STARTUP_TIMEOUT_MS;

  const restart = (await readEventsSince(entry, dep.finished_at)).find((e) => {
    const at = Date.parse(e.created_at ?? "");
    return at >= end && at <= startupEnd && unexpectedRestart(e);
  });
  if (restart) return { failure: `redemarrage en erreur pendant la fenetre de garde (${restart.type})` };

  // Le statut d'app ne suffirait pas a lui seul : la plateforme ne marque
  // `crashed` qu'au treizieme crash consecutif, soit plusieurs heures, et l'app
  // se lit `running` pendant toute la boucle. Il attrape en revanche une app
  // eteinte ou deja abandonnee, pour le prix d'une lecture.
  //
  // Seuls ces deux statuts disent quelque chose. Les etats transitoires,
  // `booting`, `restarting` et `scaling`, ne prouvent rien : refuser dessus
  // aurait mis en quarantaine une app que quelqu'un redimensionne pendant la
  // fenetre, pour une raison etrangere au deploiement.
  const state = await readAppStatus(entry);
  if ("unreadable" in state) throw new Error(`statut illisible apres la fenetre de garde : ${state.unreadable}`);
  if (BROKEN.has(state.status)) return { failure: `app "${state.status}" au bout de la fenetre de garde` };

  // Un conteneur qui n'est pas encore `running` laisse attendre, un conteneur
  // `crashed` conclut tout de suite. `stopped` attend aussi : rien ne dit que la
  // plateforme pose `deleted_at` sur l'ancienne formation avant de la marquer
  // eteinte.
  const containers = await readContainers(entry, dep.created_at);
  const broken = containers.find((c) => c.state === "crashed");
  if (broken) return { failure: `conteneur ${containerName(broken)} "${broken.state}" apres le deploiement` };
  const waiting = containers.filter((c) => c.state !== "running");
  if (containers.length > 0 && waiting.length === 0) return { failure: null };
  if (now < startupEnd) return { waiting: "conteneurs en cours de demarrage" };
  const detail = containers.length === 0 ? "aucun conteneur" : waiting.map((c) => `${containerName(c)} "${c.state}"`).join(", ");
  return { failure: `conteneurs non demarres au bout de ${STARTUP_TIMEOUT_MS / 60_000} min (${detail})` };
}

export { parseBuildpackRef };

/**
 * Journal d'un build, ou null quand il n'a pas pu etre lu. Les buildpacks
 * reellement utilises et ce qu'ils ont installe ne se lisent que la.
 */
async function readBuildOutput(entry: AppEntry, deploymentId: string): Promise<string | null> {
  // Cette route rend du texte brut, pas du JSON : elle ne passe pas par req().
  const auth = fgp
    ? fgpHeaders(fgp.api[entry.region])
    : { Authorization: `Bearer ${await bearerToken()}` };
  const res = await fetch(
    `${apiHost(entry.region)}/v1/apps/${entry.app}/deployments/${deploymentId}/output`,
    { headers: auth },
  );
  if (!res.ok) return null;
  return (await res.text()).slice(0, 512 * 1024);
}

/**
 * Ce que le releve d'un build reussi consigne : la pile lue sur le
 * deploiement, les runtimes lus dans son journal.
 */
const buildOf = (
  deploymentId: string,
  version: string | null,
  stack: string | null | undefined,
  output: string | null,
): NonNullable<LockEntry["build"]> => ({
  deployment: deploymentId,
  version,
  stack: stack ?? null,
  runtimes: output === null ? null : readRuntimes(output),
});

/**
 * Le build a consigner apres un releve. Un releve qui n'a pas trouve de build
 * reussi garde celui que le lock connaissait, qui est encore ce qui tourne. Un
 * journal illisible garde les runtimes deja lus pour ce meme deploiement : sans
 * quoi une erreur passagere les effacerait, puis le passage suivant les
 * reecrirait, et chaque aller-retour ferait un commit de lock.
 */
export function keptBuild(
  seen: LockEntry["build"] | undefined,
  known: LockEntry["build"] | undefined,
): LockEntry["build"] | undefined {
  if (!seen) return known;
  if (seen.runtimes === null && known?.deployment === seen.deployment && known.runtimes !== null) {
    return { ...seen, runtimes: known.runtimes };
  }
  return seen;
}

/**
 * Raison de refuser un build qui a perdu un buildpack, ou null.
 *
 * Un releve vide ne vaut pas disparition : readBuildpacks rend une liste vide
 * aussi bien quand le journal du build est illisible que quand il ne nomme
 * aucun buildpack, et confondre les deux aurait mis en quarantaine toute app
 * dont le journal n'a pas pu etre lu.
 */
export function buildpacksLost(
  before: ReadonlyArray<{ repo: string }>,
  after: ReadonlyArray<{ repo: string }>,
): string | null {
  if (before.length === 0 || after.length === 0) return null;
  const kept = new Set(after.map((b) => b.repo));
  const lost = before.map((b) => b.repo).filter((r) => !kept.has(r));
  return lost.length > 0 ? `buildpack retire par le build : ${lost.join(", ")}` : null;
}

type Deployment = {
  id: string;
  status: string;
  created_at: string;
  git_ref: string | null;
  /** Image de pile du build, `scalingo/scalingo-22:v21`. */
  stack_base_image?: string;
};

// Apps dont la variable de version a bouge sans build depuis le lock : le releve
// garde la version servie, et le compte en derive.
const unbuiltVariables = new Set<string>();

/** Deploiements les plus recents d'une app, du plus recent au plus ancien, quel qu'en soit le statut. */
async function recentDeployments(entry: AppRef, count: number): Promise<Deployment[]> {
  const { deployments } = await reqApi<{ deployments: Deployment[] }>(
    `${apiHost(entry.region)}/v1/apps/${entry.app}/deployments?per_page=${count}`,
    entry.region,
  );
  return deployments;
}

/**
 * Deploiements relus pour trouver le build en service, le plus recent reussi.
 * Au-dela, une app dont autant de builds ont echoue de suite n'a pas de build
 * en service connu, et rien n'est refait sans le connaitre.
 */
const DEPLOYMENTS_READ = 20;

/** Deploiement le plus recent d'une app, quel qu'en soit le statut, ou null. */
export async function lastDeployment(entry: AppRef): Promise<Deployment | null> {
  return (await recentDeployments(entry, 1))[0] ?? null;
}

/** Build en service : le deploiement reussi le plus recent de la liste, ou null. */
export const inService = (deployments: Deployment[]): Deployment | null =>
  deployments.find((d) => d.status === "success") ?? null;

async function readVariable(entry: AppRef, name: string): Promise<string | null> {
  const { variables } = await reqApi<{ variables: Array<{ name: string; value: string }> }>(
    `${apiHost(entry.region)}/v1/apps/${entry.app}/variables`,
    entry.region,
  );
  return variables.find((v) => v.name === name)?.value ?? null;
}

/**
 * Pourquoi ne pas refaire le build d'une app, ou null quand le build en service
 * est exactement la cible : meme deploiement que le lock, meme commit, meme
 * version, et une variable qui n'a pas bouge depuis.
 *
 * Le lock seul ne le prouve pas. Le releve y ecrit la variable lue, qu'un build
 * l'ait servie ou non : une montee dont la variable est posee et dont le
 * deploiement n'est jamais parti y passe pour faite, et un rebuild la
 * construirait sans sauvegarde. Chaque refus dit quoi en faire : attendre le
 * releve, rien, ou lever la quarantaine d'une montee par --force.
 */
export function rebuildRefusal(
  current: LockEntry,
  deployments: Deployment[],
  variable: string | null,
  target: Target,
  env: string,
  lift: boolean,
): { outcome: "skipped-state" | "up-to-date" | "quarantined-skip"; detail: string } | null {
  const served = inService(deployments);
  if (!served) {
    return { outcome: "skipped-state", detail: `aucun build reussi parmi les ${deployments.length} derniers deploiements` };
  }
  if (served.id !== current.build?.deployment) {
    return { outcome: "skipped-state", detail: `build en service ${served.id} pas encore releve, rebuild apres le releve` };
  }
  const sha = deployedSha(served);
  if (!sha) {
    return {
      outcome: "up-to-date",
      detail: `deja conforme, build en service sans commit lisible (git_ref "${served.git_ref || "absent"}"), rebuild impossible`,
    };
  }
  const version = current.build.version;
  if (sha !== target.sha || version !== target.version) {
    const what = `build en service ${version ?? "de version inconnue"} @ ${sha.slice(0, 7)}, cible ${target.version} @ ${target.sha.slice(0, 7)}`;
    return lift
      ? { outcome: "quarantined-skip", detail: `${what} : quarantaine d'une montee ratee, a lever par --force --app` }
      : { outcome: "skipped-state", detail: `${what} : ce serait une montee sans sauvegarde` };
  }
  if (variable !== target.version) {
    return {
      outcome: "skipped-state",
      detail: `${env} porte ${variable ?? "rien"}, pas la version du build en service : un rebuild la construirait sans sauvegarde`,
    };
  }
  return null;
}

/** Commit deploye, quand le git_ref en est un sha complet. */
export const deployedSha = (deployment: Deployment | null): string | null =>
  deployment?.git_ref && /^[0-9a-f]{40}$/.test(deployment.git_ref) ? deployment.git_ref : null;

/**
 * Releve l'etat reel d'une app et en fait une entree de lock, sans rien deployer.
 * Sert a amorcer le lock sur un parc existant : sans ca, le premier apply
 * considererait tout comme inconnu et redeploierait le parc entier pour rien.
 */
async function adoptApp(
  entry: AppEntry,
  emit: (line: string) => void = log,
  fallbackSha: string = entry.source.sha,
  known?: LockEntry,
): Promise<LockEntry> {
  const declared = await readVariable(entry, entry.tool.env);
  const recent = await recentDeployments(entry, DEPLOYMENTS_READ);
  const last = recent[0] ?? null;
  const deployed = deployedSha(last);
  const sha = deployed ?? fallbackSha;
  if (!deployed) {
    emit(
      `    (git_ref "${last?.git_ref || "absent"}" illisible, sha ${fallbackSha === entry.source.sha ? "du manifeste" : "du lock"} retenu par defaut)`,
    );
  }

  // La variable dit la version du prochain build, pas celle du binaire en
  // service. Sans deploiement depuis celui que le lock connait, aucun build ne
  // l'a servie : une montee dont la variable est posee et dont le deploiement
  // n'est jamais parti passait sinon pour faite, et l'app restait sur l'ancienne
  // version sans que rien ne le dise.
  const unbuilt = Boolean(known?.deployment && last?.id === known.deployment.id && known.tool.version !== declared);
  const version = unbuilt ? known!.tool.version : declared;
  if (unbuilt) {
    const kept = known!.tool.version ?? "non epinglee";
    emit(`    ${entry.tool.env} porte ${declared ?? "rien"}, qu'aucun build n'a servi depuis ${last!.id} : ${kept} gardee`);
    unbuiltVariables.add(keyOf(entry));
    warn(
      keyOf(entry),
      `${entry.tool.env} porte ${declared ?? "rien"} sans build depuis ${last!.id}, ${kept} en service : ` +
        `un build fait hors de l'outil construirait ${declared ?? "sans version"} sans sauvegarde. ` +
        `Remettre ${entry.tool.env} a ${kept}, ou laisser l'outil deployer la cible.`,
    );
  }

  const output = last ? await readBuildOutput(entry, last.id) : null;
  const served = inService(recent);
  const servedOutput = !served ? null : served.id === last?.id ? output : await readBuildOutput(entry, served.id);
  // La version d'un build n'est sure que si le moteur l'a consignee, ou si ce
  // build est apparu depuis le lock et reste le dernier deploiement : la
  // variable lue alors est celle qu'il a servie. Derriere un echec, elle porte
  // la cible de l'echec. Et un build que le lock connaissait deja sans sa
  // version a pu etre releve par un moteur qui recopiait la variable sans
  // condition : une montee dont le deploiement n'etait jamais parti y passait
  // pour faite, et un rebuild la construirait sans sauvegarde.
  const servedVersion = !served
    ? null
    : known?.build?.deployment === served.id
      ? (known.build.version ?? null)
      : served.id === last?.id && known?.deployment?.id !== served.id
        ? version
        : null;
  return {
    source: { repo: entry.source.repo, sha },
    tool: { env: entry.tool.env, version },
    buildpacks: output === null ? [] : readBuildpackLines(output),
    deployment: last ? { id: last.id, status: last.status, at: last.created_at } : null,
    ...(served ? { build: buildOf(served.id, servedVersion, served.stack_base_image, servedOutput) } : {}),
    backup: null,
    quarantine: null,
  };
}

/**
 * Entree de lock issue d'un releve, completee de ce que le releve ne voit pas
 * ou n'a pas pu voir : la sauvegarde, qui ne se lit pas sur l'app, et ce que le
 * lock savait du journal quand celui-ci est illisible.
 *
 * Un releve de buildpacks vide vaut journal illisible, comme apres un
 * deploiement : l'ecrire tel quel effacait ce que le lock savait, et le
 * passage suivant le reecrivait.
 */
function afterSurvey(real: LockEntry, known: LockEntry | undefined, quarantine: LockEntry["quarantine"]): LockEntry {
  const build = keptBuild(real.build, known?.build);
  // Construite cle par cle : le lock se compare en texte d'un passage a
  // l'autre, et un ordre de cles qui bouge ferait un commit sans changement.
  return {
    source: real.source,
    tool: real.tool,
    buildpacks: real.buildpacks.length > 0 ? real.buildpacks : (known?.buildpacks ?? []),
    deployment: real.deployment,
    ...(build ? { build } : {}),
    backup: known?.backup ?? null,
    quarantine,
  };
}

/**
 * Formes admises des trois valeurs qui entrent dans une URL de l'API GitHub.
 *
 * Le manifeste passe le schema a chaque execution, mais ni `lock.json` ni le
 * journal de build : un depot ou un sha venus de la peuvent valoir n'importe
 * quoi, et ils sont interpoles dans un chemin d'URL.
 *
 * Le premier caractere de chaque moitie d'un depot ne peut pas etre un point,
 * ce qui ecarte les segments `.` et `..`. Le motif du schema les laisse passer,
 * lui, puisqu'il admet le point, et `../..` sortirait de la route visee. Celui
 * de la branche reprend le motif du schema, qui interdit `..` et la barre en
 * tete comme en queue, en laissant celles du milieu : `feat/x` est une branche.
 */
export const isRepoRef = (repo: string): boolean =>
  /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(repo);
export const isShaRef = (sha: string): boolean => /^[0-9a-f]{40}$/.test(sha);
export const isBranchRef = (branch: string): boolean =>
  /^(?!.*\.\.)(?!\/)(?!.*\/$)[A-Za-z0-9._\/-]+$/.test(branch);

const refCache = new Map<string, boolean>();

/**
 * Un sha epingle doit appartenir a la branche declaree.
 *
 * Sans ce controle, une app deployee depuis une branche specifique peut etre
 * redeployee depuis une autre et perdre en silence ce que sa branche apportait.
 * Cas concret : une branche dont le .buildpacks ajoute un oauth2-proxy devant
 * l'outil. Deployer l'app depuis la branche principale exposerait l'instance
 * sans authentification, et rien dans le statut du deploiement ne le
 * signalerait.
 *
 * Retourne null quand GitHub est injoignable : on ne bloque pas sur une panne.
 * Un sha hors forme en rend autant, mais en le disant : le second appel passe
 * celui du lock, que rien ne valide, et un lock laisse un sha vide derriere une
 * premiere prise en charge en echec. L'URL batie avec rendait alors 404, donc
 * null, donc ce controle se desactivait sans que rien ne le signale.
 */
async function shaIsOnBranch(
  appKey: string,
  repo: string,
  branch: string,
  sha: string,
): Promise<boolean | null> {
  const key = `${repo}@${branch}...${sha}`;
  const cached = refCache.get(key);
  if (cached !== undefined) return cached;
  if (!isRepoRef(repo) || !isBranchRef(branch) || !isShaRef(sha)) {
    warn(appKey, `${repo}@${branch}...${sha || "vide"} hors forme, appartenance du sha a la branche non verifiee`);
    return null;
  }
  try {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "scalingo-watcher",
    };
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const res = await fetch(`https://api.github.com/repos/${repo}/compare/${branch}...${sha}`, { headers });
    if (!res.ok) return null;
    const body = (await res.json()) as { status?: string };
    // identical : le sha est la tete de branche. behind : c'est un ancetre, donc
    // un epinglage volontaire sur un commit plus ancien. Les deux sont legitimes.
    const ok = body.status === "identical" || body.status === "behind";
    refCache.set(key, ok);
    return ok;
  } catch {
    return null;
  }
}

// Une panne est retenue comme une absence, pour que le refaire app par app sur
// un depot commun ne coute pas des appels pour le meme silence. L'echeance, elle,
// n'est annoncee qu'une fois par couple depot-commit.
const declaredCache = new Map<string, string[] | null>();

/** Depots des entrees d'un `.buildpacks`, rendu en base64 par l'API GitHub. */
const buildpacksFile = (content: string): string[] =>
  Buffer.from(content, "base64")
    .toString("utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"))
    .map((l) => parseBuildpackRef(l).repo);

/**
 * Buildpacks que le `.buildpacks` du depot applicatif declare a ce commit. Une
 * liste vide quand ce commit n'a pas ce fichier, null quand GitHub n'a pas
 * repondu : le fichier absent est une mesure, la panne est une ignorance, et
 * les confondre revient a ne pas garder le cas que ce controle vise le plus.
 *
 * C'est la seule facon de savoir avant un build ce qu'il va charger : l'API
 * Scalingo n'expose pas ce fichier, et le journal de build ne le dit qu'apres.
 *
 * Une panne laisse deployer, comme partout ailleurs ici, mais elle s'annonce.
 * `shaIsOnBranch` se tait sur la sienne, et sans GITHUB_TOKEN un 403 de quota y
 * desactive le controle sans que rien ne le dise : un garde muet quand il
 * n'a pas pu regarder est indiscernable d'un garde qui n'a rien trouve.
 */
async function declaredBuildpacks(key: string, repo: string, sha: string): Promise<string[] | null> {
  const cacheKey = `${repo}@${sha}`;
  const cached = declaredCache.get(cacheKey);
  if (cached !== undefined) return cached;
  // Le manifeste passe le schema a chaque execution, le lock non : son depot et
  // son sha arrivent ici tels qu'ils ont ete ecrits, et ils entrent dans une
  // URL. Le lock sait porter un sha vide, qu'une premiere prise en charge en
  // echec y laisse, et l'API aurait alors rendu une absence de fichier, donc
  // compte tous les buildpacks comme retires.
  if (!isRepoRef(repo) || !isShaRef(sha)) {
    warn(key, `couple ${repo}@${sha || "vide"} hors forme, aucun retrait de buildpack verifie`);
    declaredCache.set(cacheKey, null);
    return null;
  }
  let declared: string[] | null = null;
  let failure: string | null = null;
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/contents/.buildpacks?ref=${sha}`, {
      headers: ghHeaders(),
    });
    if (res.ok) {
      const body = (await res.json()) as { content?: string; encoding?: string };
      if (body.encoding === "base64" && typeof body.content === "string") declared = buildpacksFile(body.content);
      else failure = `contenu illisible, encodage ${body.encoding ?? "absent"}`;
    } else if (res.status === 404) {
      // Un 404 est une mesure, pas une panne : ce commit ne declare aucun
      // buildpack par ce fichier. Le tenir pour inconnu laissait passer le
      // retrait le plus total, celui d'un commit qui supprime le `.buildpacks`.
      declared = [];
    } else {
      failure = `${res.status} ${res.statusText}`;
    }
  } catch (e) {
    failure = (e as Error).message.slice(0, 120);
  }
  if (failure) {
    warn(key, `.buildpacks de ${repo} illisible a ${sha.slice(0, 7)}, aucun retrait de buildpack verifie : ${failure}`);
  }

  declaredCache.set(cacheKey, declared);
  return declared;
}

/**
 * Buildpacks en service que le commit vise ne declare plus.
 *
 * Trois conditions, et chacune ecarte un faux positif qui lui est propre. Le
 * buildpack doit avoir ete releve dans le build en service, pour qu'on parle de
 * ce qui tourne et non de ce qu'un fichier annonce. Il doit figurer au
 * `.buildpacks` du commit en service : celui que ce fichier ne nomme pas vient
 * de BUILDPACK_URL, que le prochain build rechargera de la meme facon, donc il
 * ne disparait pas. Il doit manquer a celui du commit vise, qui est la
 * disparition elle-meme.
 */
export function buildpacksDropped(
  inService: ReadonlyArray<{ repo: string }>,
  declaredNow: readonly string[] | null,
  declaredNext: readonly string[] | null,
): string[] {
  if (!declaredNow || !declaredNext) return [];
  const now = new Set(declaredNow);
  const next = new Set(declaredNext);
  return inService.map((b) => b.repo).filter((r) => now.has(r) && !next.has(r));
}

// ---------------------------------------------------------------- application

const keyOf = (e: AppRef) => `${e.region}/${e.app}`;
const sameTarget = (a: Target, b: Target) => a.sha === b.sha && a.version === b.version;
const targetOf = (e: AppEntry): Target => ({ sha: e.source.sha, version: e.tool.version });

/**
 * La cible est atteinte quand le reel y correspond et qu'un deploiement reussi
 * l'y a mise.
 *
 * Faire porter ce constat au seul couple version-commit laissait un echec se
 * lire comme un succes : sur echec, la variable de version porte deja la
 * nouvelle valeur, que l'outil ne remet pas, et le deploiement rate a pour
 * git_ref le commit de la cible. Le releve concluait donc que la cible etait
 * atteinte, levait la quarantaine, et la reconciliation suivante retentait la
 * meme cible avec une sauvegarde fraiche, toutes les heures.
 */
export const targetReached = (
  real: Pick<LockEntry, "source" | "tool" | "deployment">,
  target: Target,
): boolean =>
  real.source.sha === target.sha &&
  real.tool.version === target.version &&
  real.deployment?.status === "success";

/** Motif de la quarantaine d'un rebuild parti dont le verdict s'est perdu. */
export const LOST_VERDICT = "rebuild sans verdict";

/**
 * Quarantaine d'un verdict perdu, une fois le deploiement conclu en succes par
 * Scalingo : levee si la fenetre de garde, relue apres coup, n'a rien vu,
 * confirmee sinon. Un statut `success` ne dit pas que l'outil tient : sans cette
 * relecture, un JDK qui fait boucler l'app au demarrage levait la suspension.
 */
async function lostVerdictSettled(
  entry: AppEntry,
  manifest: Manifest,
  quarantine: NonNullable<LockEntry["quarantine"]>,
): Promise<LockEntry["quarantine"]> {
  try {
    const dep = await readDeployment(entry, quarantine.deploymentId!);
    const window = settleOf(entry, manifest.defaults).window;
    const verdict = await settleVerdict(entry, window, { created_at: dep.created_at, finished_at: dep.finished_at ?? dep.created_at });
    if ("waiting" in verdict) return quarantine;
    if (verdict.failure) return { ...quarantine, reason: `${verdict.failure}, constate au releve` };
    log(`  ${keyOf(entry)} : ${quarantine.deploymentId} conclu en succes, fenetre de garde relue sans incident, quarantaine levee`);
    return null;
  } catch (e) {
    log(`  ${keyOf(entry)} : verdict de ${quarantine.deploymentId} toujours illisible (${(e as Error).message.slice(0, 160)}), quarantaine maintenue`);
    return quarantine;
  }
}

/**
 * Quarantaine qui survit a un releve. Elle tombe quand la cible est atteinte,
 * sauf par le deploiement meme qu'elle a juge : Scalingo le dit `success`
 * quand c'est la fenetre de garde qui l'a refuse, et le releve suivant levait la
 * quarantaine d'une app en boucle de crash.
 */
export function keptQuarantine(
  real: Pick<LockEntry, "source" | "tool" | "deployment">,
  target: Target,
  quarantine: LockEntry["quarantine"],
): LockEntry["quarantine"] {
  if (!quarantine) return null;
  // Le verdict perdu d'un rebuild se lit au releve, sur le deploiement meme.
  if (quarantine.reason === LOST_VERDICT && real.deployment?.id === quarantine.deploymentId) {
    if (real.deployment.status === "success") return null;
    if (TERMINAL.test(real.deployment.status)) return { ...quarantine, reason: `${real.deployment.status}, constate au releve` };
    return quarantine;
  }
  return targetReached(real, target) && real.deployment?.id !== quarantine.deploymentId ? null : quarantine;
}

/**
 * Vrai quand la cible est strictement anterieure a la version en service.
 *
 * Le manifeste dit l'intention, pas la verite : une app montee a la main avant
 * que le manifeste ne suive se ferait redescendre au passage suivant, sur une
 * base portant deja les migrations de la version superieure, que l'ancien
 * binaire refuse de demarrer. Et une migration ne se defait pas en redeployant
 * l'ancienne version, seulement en restaurant la base.
 *
 * La comparaison est purement numerique, sans egard pour les lignes de
 * publication. Un changement de ligne vers un numero inferieur est donc refuse
 * comme le reste : chez Metabase c'est un passage de l'Enterprise a l'OSS, qui
 * merite une decision explicite au moins autant qu'une descente ordinaire.
 * Ecarter les lignes entre elles aurait inverse les risques pour tout autre
 * outil, ou le premier composant est bien la majeure : la descente la plus
 * destructrice, de 12.1 a 11.6, serait passee quand 12.1.3 vers 12.1.0 etait
 * refusee.
 *
 * Deux trous, que la fonction ne pretend pas couvrir. Une version glissante ne
 * designe pas ce qui est servi, d'ou pinnedVersion et non parseSemver : v0.63.x
 * lue comme 0.63.0 passerait pour une descente face a tout correctif de sa
 * ligne. Et rien n'est compare au-dela des composants numeriques de tete, donc
 * 1.27.4-2 vers 1.27.4-1 n'est pas vu. Une version servie glissante releve de
 * runningVersionUnknown.
 */
export function targetGoesBack(deployed: string | null, target: string): boolean {
  if (!deployed) return false;
  const [running, wanted] = [pinnedVersion(deployed), pinnedVersion(target)];
  return running !== null && wanted !== null && cmpVersion(wanted, running) < 0;
}

/**
 * Vrai quand la variable porte une valeur qui ne designe aucune version, comme
 * `latest` ou un alias en `.x`, et que la cible en change. Ce qui tourne est
 * alors inconnu, et une descente indiscernable d'une montee.
 *
 * Refuser plutot que lire la version servie. Metabase la donne a
 * `/api/session/properties`, muet derriere un oauth2-proxy, et dans sa ligne de
 * demarrage, dans des journaux hors de portee du proxy et elagues au-dela du
 * debit d'ingestion, ou une ligne absente ne prouve rien. Et chaque outil la
 * dirait autrement.
 *
 * Une variable absente n'est pas couverte : c'est un etat d'amorcage, que ce
 * controle bloquerait sur tout le parc.
 */
export function runningVersionUnknown(deployed: string | null, target: string): boolean {
  return deployed !== null && deployed !== target && pinnedVersion(deployed) === null;
}

/**
 * `failed` = Scalingo a rendu un statut terminal non reussi. La cible est en
 * cause, on met en quarantaine.
 * `error` = on n'a pas pu mener l'operation a son terme (reseau, API, sauvegarde
 * impossible, attente trop longue). Rien ne dit que la cible est mauvaise, donc
 * pas de quarantaine : geler l'app sur un 502 passager la bloquerait jusqu'a la
 * prochaine version publiee. Sur l'eclaireur, un `failed` arrete la vague et un
 * `error` laisse l'app suivante reprendre le role, jusqu'a deux interruptions
 * consecutives.
 */
type Outcome =
  | "up-to-date"
  | "quarantined-skip"
  | "deployed"
  // Un build refait a l'identique ne dit rien d'une cible nouvelle : il ne
  // tient pas lieu d'eclaireur, sinon les montees partiraient de front derriere
  // lui sans qu'aucune app ait valide leur version.
  | "rebuilt"
  | "failed"
  | "error"
  | "planned"
  // Ecarte avant toute tentative : le manifeste ou l'etat de l'app s'y oppose.
  // Distinct de "error", qui signale une operation entamee puis interrompue, et
  // qui seule justifie d'arreter la vague.
  | "rejected"
  | "paused"
  | "skipped-state"
  // Lance et consigne en vol : le verdict viendra d'un passage suivant.
  | "started";

/**
 * Statuts Scalingo sur lesquels on ne deploie pas.
 *
 * `stopped` : l'app est eteinte, sans doute volontairement. La redemarrer par un
 * deploiement serait une decision qui n'appartient pas au watcher.
 * `crashed` : elle est deja cassee, un deploiement rendrait indistinguables
 * l'echec du deploiement et la panne preexistante.
 * `restarting` / `scaling` / `booting` : etats transitoires, on repassera.
 */
const NOT_DEPLOYABLE = new Set(["stopped", "crashed", "restarting", "scaling", "booting"]);

/**
 * Rend le statut de l'application, ou la raison pour laquelle il est illisible.
 *
 * L'ancienne version avalait l'erreur et rendait null, ce qui faisait passer
 * l'application pour deployable : le garde-fou qui refuse de deployer une app
 * arretee se desactivait donc des que la lecture echouait. Une tentative a ete
 * faite sur une app arretee pour cette raison exacte.
 */
async function readAppStatus(
  entry: AppEntry,
): Promise<{ status: string; stack: string | null } | { unreadable: string }> {
  try {
    const { app } = await reqApi<{ app: { status: string; stack_base_image?: string; stack_id?: string } }>(
      `${apiHost(entry.region)}/v1/apps/${entry.app}`,
      entry.region,
    );
    return { status: app.status, stack: app.stack_id ?? null };
  } catch (e) {
    return { unreadable: (e as Error).message };
  }
}

/**
 * Stacks proposes par la region, avec leur date de depreciation.
 *
 * Un stack qui arrive en fin de vie ne casse rien le jour meme : il cesse
 * d'abord de recevoir des correctifs, puis les builds finissent par echouer.
 * C'est exactement le genre d'echeance qu'on ne voit pas venir sans la
 * surveiller, d'ou sa place ici plutot que dans une note quelque part.
 */
type Stack = {
  name: string;
  deprecatedAt: string | null;
  /** Image courante de la pile, `scalingo/scalingo-22:v21`, qu'un build prendrait. */
  baseImage: string | null;
};

const stackCache = new Map<string, Map<string, Stack>>();

// Pile de chaque app, relevee avec son etat : un rebuild la reprend, et c'est
// elle qui dit quel inventaire et quelle image il prendrait.
const appStacks = new Map<string, string>();

async function readStacks(region: string): Promise<Map<string, Stack>> {
  const cached = stackCache.get(region);
  if (cached) return cached;
  const out = new Map<string, Stack>();
  try {
    const { stacks } = await reqApi<{
      stacks: Array<{ id: string; name: string; deprecated_at: string | null; base_image?: string }>;
    }>(`${apiHost(region)}/v1/features/stacks`, region);
    for (const s of stacks) out.set(s.id, { name: s.name, deprecatedAt: s.deprecated_at, baseImage: s.base_image ?? null });
  } catch (e) {
    // Une echeance qu'on n'a pas pu lire ne doit pas empecher de deployer, mais
    // elle ne doit pas non plus passer pour une absence d'echeance : sans ce
    // signalement, une surveillance muette serait indiscernable d'un parc sain.
    warn(region, `liste des stacks illisible, aucune echeance n'a pu etre verifiee : ${(e as Error).message.slice(0, 200)}`);
  }
  stackCache.set(region, out);
  return out;
}

/**
 * Une app en pause est lue a chaque passage, jamais ecrite. C'est le cas d'une
 * app dont le compte n'est que collaborateur : on la suit sans y toucher.
 *
 * Son lock suit le reel, comme sous --reconcile. Fige a l'amorcage, il faisait
 * porter les failles et le tableau de bord sur une version qui ne tournait
 * plus, et a la reprise le plan partait d'un etat faux.
 */
async function observePaused(
  entry: AppEntry,
  lock: Lock,
  token: string,
  emit: (line: string) => void,
): Promise<Outcome> {
  const key = keyOf(entry);
  const current = lock.apps[key];
  if (!token && !fgp) {
    emit(`  ${key} : en pause, non relevee faute d'acces`);
    return "paused";
  }
  const state = await readAppStatus(entry);
  if (!("unreadable" in state) && state.stack) {
    appStacks.set(key, state.stack);
    await warnDeprecatedStack(entry, state.stack);
  }

  let real: LockEntry;
  try {
    real = await adoptApp(entry, emit, current?.source.sha || entry.source.sha, current);
  } catch (e) {
    emit(`  ${key} : en pause, releve impossible, lock laisse en l'etat`);
    emit(`    ${(e as Error).message.slice(0, 240)}`);
    note(key, `en pause, releve impossible : ${(e as Error).message.slice(0, 240)}`);
    return "paused";
  }

  const pin = (e: { tool: { version: string | null }; source: { sha: string } }) =>
    `${e.tool.version ?? "non epinglee"} @ ${e.source.sha.slice(0, 7) || "?"}`;
  const status = "unreadable" in state ? "etat illisible" : `etat "${state.status}"`;
  // L'ecart s'annonce sur le couple version-commit, qui est ce que les deux
  // lignes affichent : dire "ecart" en montrant deux fois le meme pin n'aurait
  // aucun sens. La quarantaine, elle, demande la preuve d'un deploiement reussi.
  const samePin = real.source.sha === entry.source.sha && real.tool.version === entry.tool.version;
  emit(`  ${key} : en pause, lue sans rien ecrire, ${status}, ${pin(real)}`);
  if (!samePin) emit(`    ecart avec le manifeste (${pin(entry)}), aucune action`);
  if (current && (current.tool.version !== real.tool.version || current.source.sha !== real.source.sha)) {
    emit(`    a bouge hors du watcher, le lock disait ${pin(current)}`);
  }
  // Aucune sauvegarde n'a ete faite : la derniere connue reste la bonne. La
  // quarantaine tombe si l'app a atteint la cible, comme sous --reconcile.
  const quarantine = keptQuarantine(real, targetOf(entry), current?.quarantine ?? null);
  // Sans cette ligne, une quarantaine maintenue sur une app dont le pin
  // correspond ne s'expliquait nulle part.
  if (samePin && quarantine) emit(`    quarantaine maintenue, aucun deploiement reussi sur cette cible`);
  lock.apps[key] = afterSurvey(real, current, quarantine);
  return "paused";
}

async function warnDeprecatedStack(entry: AppEntry, stackId: string): Promise<void> {
  const stack = (await readStacks(entry.region)).get(stackId);
  if (!stack?.deprecatedAt) return;
  const days = Math.round((Date.parse(stack.deprecatedAt) - Date.now()) / 86400000);
  warn(
    keyOf(entry),
    days > 0
      ? `tourne sur le stack ${stack.name}, deprecie dans ${days} jour(s), le ${stack.deprecatedAt.slice(0, 10)}`
      : `tourne sur le stack ${stack.name}, deprecie depuis le ${stack.deprecatedAt.slice(0, 10)}`,
  );
}

/**
 * Age au-dela duquel la reconciliation refait a l'identique le build d'une app
 * conforme.
 *
 * Ce que le build installe sans que le manifeste le dise, le JDK, l'image de la
 * pile, un binaire dont le buildpack fixe la version, n'avance qu'a un nouveau
 * build : un redemarrage relance la meme image. Les correctifs de l'outil
 * rebuildent d'ordinaire le parc tous les un a trois jours, et cette regle ne
 * fait que borner la queue, une ligne qui ne recoit plus de correctif.
 *
 * Aucune source externe : la regle ne depend que de la date du dernier build,
 * et couvre ce qu'on saurait prevoir comme ce qu'on ne saurait pas.
 */
export const REBUILD_AFTER_DAYS = 7;

/**
 * Heures UTC ou la reconciliation refait un build par age, de 0 h inclus a 5 h
 * exclus : la nuit en France, sur la plage ou la fusion automatique des
 * correctifs place deja les deploiements. Sans plage, le rebuild partirait au
 * premier passage apres sept jours, et les passages reels s'espacant de trois a
 * six heures et demie, son heure glisserait d'une semaine a l'autre vers la
 * journee. Le moteur ne connait pas le fuseau du parc : la plage est fixe.
 */
export const REBUILD_HOURS_UTC = { from: 0, to: 5 } as const;

export const inRebuildWindow = (now: number): boolean => {
  const hour = new Date(now).getUTCHours();
  return hour >= REBUILD_HOURS_UTC.from && hour < REBUILD_HOURS_UTC.to;
};

/** Age en jours entiers d'un build qui a depasse le seuil, ou null. */
export function staleBuildDays(at: string | null | undefined, now: number): number | null {
  if (!at) return null;
  const t = Date.parse(at);
  if (Number.isNaN(t)) return null;
  const days = Math.floor((now - t) / 86_400_000);
  return days >= REBUILD_AFTER_DAYS ? days : null;
}

/**
 * App dont la quarantaine suspend les rebuilds par age, ou null.
 *
 * Tant qu'un rebuild a echoue quelque part, aucun build n'est refait par age :
 * une quarantaine n'arrete pas la vague, et chaque app vieillie casserait sinon
 * sur la meme cause, un JDK ou une tete de buildpack defectueux, que rien ne
 * declare au manifeste. Lue dans le lock et non gardee en memoire : l'echec
 * constate par une reprise doit arreter le passage ordinaire suivant, dans un
 * autre processus. Une app en pause ou sortie du manifeste ne suspend rien.
 */
export function rebuildSuspendedBy(lock: Lock, apps: readonly AppEntry[]): string | null {
  for (const entry of apps) {
    if (entry.paused) continue;
    const key = keyOf(entry);
    if (lock.apps[key]?.quarantine?.rebuild) return key;
  }
  return null;
}

/**
 * Pourquoi refaire a l'identique le build d'une app conforme (`due`), pourquoi
 * pas encore alors qu'il a l'age (`later`), ou null.
 *
 * --rebuild passe outre l'age, la plage et la suspension. Un plan `due` ne
 * suffit pas a lancer : le lancement confirme encore sur Scalingo que le build
 * en service est celui que le lock decrit.
 */
export function rebuildPlan(
  current: LockEntry,
  suspendedBy: string | null,
  now: number,
  mode: { rebuild: boolean; reconcile: boolean },
): { due: string } | { later: string } | null {
  if (mode.rebuild) return { due: "demande par --rebuild" };
  if (!mode.reconcile) return null;
  const at = current.deployment?.at;
  const days = staleBuildDays(at, now);
  if (days === null) return null;
  const age = `build du ${at!.slice(0, 10)}, vieux de ${days} jours`;
  if (!current.build) return { later: `${age}, build en service pas encore releve` };
  if (current.build.version === null) return { later: `${age}, version du build en service non attestee` };
  if (suspendedBy) return { later: `${age}, rebuilds par age suspendus` };
  if (!inRebuildWindow(now)) {
    return { later: `${age}, refait entre ${REBUILD_HOURS_UTC.from} h et ${REBUILD_HOURS_UTC.to} h UTC` };
  }
  return { due: age };
}

async function launchApp(
  entry: AppEntry,
  manifest: Manifest,
  lock: Lock,
  token: string,
  emit: (line: string) => void,
): Promise<Outcome> {
  const key = keyOf(entry);
  const current = lock.apps[key];
  const sameRepo = current?.source.repo === entry.source.repo;
  const target = targetOf(entry);

  // Un passage ne lance jamais une app en vol, il la fait avancer. Seul le plan
  // passe ici sans l'avoir avancee : il doit dire qu'elle est en cours, et non
  // annoncer un deploiement deja parti.
  if (current?.inflight) {
    emit(`  ${key} : ${flightLabel(current.inflight)}, conclue par un passage suivant`);
    return "skipped-state";
  }

  // La pause est une decision, pas un constat : elle vaut meme si l'app tourne.
  if (entry.paused) return observePaused(entry, lock, token, emit);

  // Avant tout le reste : une app qu'on ne doit pas reveiller reste tranquille.
  // Ce n'est pas un echec, donc pas de quarantaine et pas de code de sortie.
  // `token` est vide quand le proxy porte l'authentification : le tester
  // revenait a desactiver ce controle pour tout le monde depuis la bascule.
  if (token || fgp) {
    const state = await readAppStatus(entry);
    if ("unreadable" in state) {
      // Dans le doute on ne deploie pas : c'est le sens de tout le reste ici.
      emit(`  ${key} : etat illisible, rien n'est tente`);
      emit(`    ${state.unreadable.slice(0, 240)}`);
      note(key, `etat illisible : ${state.unreadable.slice(0, 240)}`);
      return "rejected";
    }
    if (state.stack) {
      appStacks.set(key, state.stack);
      await warnDeprecatedStack(entry, state.stack);
    }

    if (NOT_DEPLOYABLE.has(state.status)) {
      emit(`  ${key} : etat "${state.status}", non deployable, laissee en l'etat`);
      return "skipped-state";
    }
  }

  // Une entree sans deploiement reussi ne vaut pas conformite : elle peut avoir
  // ete creee par un echec, auquel cas elle ne decrit aucun etat reellement atteint.
  const everDeployed = current?.deployment?.status === "success";
  const onTarget = Boolean(current && current.source.sha === target.sha && current.tool.version === target.version);
  let rebuild: string | null = null;

  // Un rebuild rate se leve par --rebuild, par la meme branche sans
  // sauvegarde : --force, la sortie ordinaire d'une quarantaine, sauvegarderait
  // et remplacerait le point de restauration d'avant la derniere montee. La
  // confirmation du lancement refuse la levee quand la quarantaine porte sur une
  // montee ratee, dont la cible n'est pas le build en service.
  const lift = OPT.rebuild && Boolean(current?.quarantine?.rebuild && sameTarget(current.quarantine.target, target));
  if (lift) rebuild = "demande par --rebuild, sortie de quarantaine";
  else if (!OPT.force && current && everDeployed && onTarget && !current.quarantine) {
    const plan = rebuildPlan(current, rebuildSuspendedBy(lock, manifest.apps), Date.now(), {
      rebuild: OPT.rebuild,
      reconcile: OPT.reconcile,
    });
    if (!plan || "later" in plan) {
      emit(`  ${key} : deja conforme${plan ? `, ${plan.later}` : ""}`);
      if (plan && current.build?.version === null) {
        warn(
          key,
          `build de plus de ${REBUILD_AFTER_DAYS} jours dont la version n'est pas attestee : aucun rebuild par age. ` +
            `Le prochain deploiement par l'outil l'atteste, ou --force --app, avec sauvegarde.`,
        );
      }
      return "up-to-date";
    }
    rebuild = plan.due;
  }

  // La quarantaine memorise la cible qui a echoue. Elle se libere d'elle-meme
  // des que le manifest pointe ailleurs, sans intervention.
  if (!OPT.force && !lift && current?.quarantine && sameTarget(current.quarantine.target, target)) {
    emit(`  ${key} : en quarantaine sur cette cible depuis ${current.quarantine.at.slice(0, 10)} (${current.quarantine.reason}), ignoree`);
    return "quarantined-skip";
  }

  // Deux axes bougent independamment : la version de l'outil, portee par une
  // variable, et le commit du depot applicatif. Les afficher separement evite de
  // lire "v0.63.15 @ 3f2c1a8 -> v0.63.15 @ 4b7c2f1" pour comprendre que seul le
  // second a change.
  if (current && !sameRepo) {
    emit(`  ${key} : changement de depot, ${current.source.repo} -> ${entry.source.repo}`);
  }

  const changes: string[] = [];
  if (rebuild) {
    changes.push(`rebuild a l'identique, ${rebuild}, ${target.version} @ ${target.sha.slice(0, 7)}`);
  } else if (OPT.force && everDeployed && current!.source.sha === target.sha && current!.tool.version === target.version) {
    changes.push(`redeploiement force a l'identique, ${target.version} @ ${target.sha.slice(0, 7)}`);
  } else if (!everDeployed) {
    changes.push(`premiere prise en charge, cible ${target.version} @ ${target.sha.slice(0, 7)}`);
  } else {
    if (current!.tool.version !== target.version) {
      changes.push(`outil ${current!.tool.version ?? "non epinglee"} -> ${target.version}`);
    }
    if (current!.source.sha !== target.sha) {
      const was = current!.source.sha.slice(0, 7) || "?";
      changes.push(`source ${entry.source.branch} ${was} -> ${target.sha.slice(0, 7)}`);
    }
    if (current!.quarantine) changes.push("sortie de quarantaine");
  }
  emit(`  ${key} : ${changes.join(", ")}`);

  // Trois controles sur la provenance de ce qu'on deploie.
  //
  // Le premier verifie que le manifeste est coherent avec lui-meme : un sha
  // epingle doit appartenir a la branche qu'il declare suivre.
  if ((await shaIsOnBranch(key, entry.source.repo, entry.source.branch, target.sha)) === false) {
    emit(`    INCOHERENCE : ${target.sha.slice(0, 7)} n'est pas sur la branche ${entry.source.branch} de ${entry.source.repo}`);
    emit(`    rien n'est tente`);
    note(key, `le manifeste se contredit : ${target.sha.slice(0, 7)} n'est pas sur la branche ${entry.source.branch} de ${entry.source.repo}. Rien n'a ete tente.`);
    return "rejected";
  }

  // Le second verifie que le manifeste dit vrai sur ce qui tourne. Si le commit
  // deploye n'appartient pas a la branche declaree, alors ou bien la branche du
  // manifeste est fausse, ou bien on s'appreterait a changer l'app de branche.
  // Les deux mettent en jeu ce que la branche d'origine apportait, et aucun ne
  // doit se produire sans decision explicite.
  // Ce controle attrape une app qui tourne un commit etranger a la branche
  // declaree, signe d'un manifeste faux ou d'un deploiement hors watcher. Il ne
  // vaut qu'a depot constant : quand le manifeste change de depot, le commit en
  // place lui est forcement etranger, et ce n'est pas une anomalie mais la
  // consequence du changement voulu.
  //
  // Ni ce controle ni celui des buildpacks ne renvoient vers le lock. La phase
  // de releve y ecrase l'entree par l'etat reel avant que l'application ne la
  // lise, et commit-lock repousse ce qu'elle a ecrit : une edition a la main ne
  // survit pas au premier passage qui a l'acces Scalingo. Le seul moyen d'y
  // faire passer la garde serait d'inscrire un commit que l'app ne sert pas, ce
  // qui desarme du meme coup le controle des buildpacks, lequel ne regarde que
  // les entrees dont le commit differe de la cible.
  if (sameRepo && current?.source.sha && current.source.sha !== target.sha) {
    if ((await shaIsOnBranch(key, entry.source.repo, entry.source.branch, current.source.sha)) === false) {
      const running = current.source.sha.slice(0, 7);
      emit(`    CHANGEMENT DE BRANCHE : l'app tourne ${running}, absent de ${entry.source.branch}`);
      emit(`    fusionne ${running} dans ${entry.source.branch}, ou declare la branche qui le contient`);
      note(
        key,
        `changement de branche : l'app tourne ${running}, absent de ${entry.source.branch}. ` +
          `Fusionner ${running} dans ${entry.source.branch}, un cherry-pick en fabriquant un autre, ` +
          `ou declarer au manifeste la branche qui le contient. Si ce commit est a abandonner, ` +
          `deployer ${entry.source.branch} a la main une fois pour y ramener le reel. ` +
          `Editer le lock ne debloque rien : le releve le reecrit depuis l'etat reel au passage suivant.`,
      );
      return "rejected";
    }
  }

  // Le troisieme ne regarde plus d'ou vient le commit mais ce qu'il emporte.
  // Les deux precedents ne voient qu'une declaration incoherente avec
  // elle-meme : une declaration coherente mais fausse, branche et sha d'accord
  // sur un commit qui ne porte pas le meme `.buildpacks`, les passe tous les
  // deux. C'est par la que l'oauth2-proxy devant un outil se perd, puisque rien
  // du statut du deploiement ne le signalerait.
  if (current && current.buildpacks.length > 0 && (!sameRepo || current.source.sha !== target.sha)) {
    const dropped = buildpacksDropped(
      current.buildpacks,
      await declaredBuildpacks(key, current.source.repo, current.source.sha),
      await declaredBuildpacks(key, entry.source.repo, target.sha),
    );
    if (dropped.length > 0) {
      const aimed = target.sha.slice(0, 7);
      const lost = dropped.join(", ");
      emit(`    BUILDPACK RETIRE : ${aimed} ne declare plus ${lost}`);
      emit(`    remets ${lost} au .buildpacks de ${aimed}, ou vise un commit qui le declare`);
      note(
        key,
        `buildpack retire : ${aimed} ne declare plus ${lost}, en service sur cette app. ` +
          `Remettre ${lost} au .buildpacks de ${aimed}, ou viser par le manifeste un commit qui le declare. ` +
          `Si le retrait est voulu, deployer ${aimed} a la main une fois pour que le releve le constate. ` +
          `Editer le lock ne debloque rien : le releve le reecrit depuis l'etat reel au passage suivant.`,
      );
      return "rejected";
    }
  }

  // Quatrieme controle, sur le sens de l'ecart et non plus sur ce qu'il emporte.
  // Les trois precedents verifient ce qu'on deploie ; celui-ci verifie qu'on ne
  // recule pas. Il ne vaut que face a une version que le lock
  // dit reellement en service : apres un echec, la variable porte la nouvelle
  // valeur sans que le binaire ait change, et refuser le retour en arriere
  // serait precisement refuser la seule reaction sensee.
  // La version servie est celle du build en service quand le lock la connait :
  // apres un echec, montee ou rebuild, la variable porte la cible ratee et le
  // dernier deploiement n'est plus un succes, mais l'ancien binaire tourne
  // toujours sur sa base.
  const running = current?.build?.version ?? (everDeployed ? current!.tool.version : null);
  const runningSaid =
    current?.build?.version && current.build.version !== current.tool.version
      ? `le build en service est en ${running}`
      : `${entry.tool.env} porte ${running}`;
  if (!OPT.force && running !== null && targetGoesBack(running, target.version)) {
    // Sans build consigne, "la variable porte" et non "l'app tourne" : c'est
    // tout ce qu'on sait. La variable dit la version du prochain build, et
    // personne n'expose celle du binaire en service.
    const was = runningSaid;
    emit(`    DESCENTE DE VERSION : ${was}, le manifeste demande ${target.version}`);
    emit(`    aligne le manifeste sur ce qui tourne, ou restaure la base avant de forcer la descente`);
    note(
      key,
      `descente de version : ${was}, le manifeste demande ${target.version}. ` +
        `Aligner le manifeste sur ce qui tourne, ou restaurer la base avant de forcer la descente par --force --app.`,
    );
    return "rejected";
  }

  // Le controle precedent se tait face a une version qui ne se compare pas.
  // Le 2026-11-04, une variable a `latest` a laisse passer v0.64.4.3 sur une base
  // que `latest`, alors v0.65.2, avait deja migree, et l'app n'a plus demarre.
  if (!OPT.force && running !== null && runningVersionUnknown(running, target.version)) {
    const was = runningSaid;
    emit(`    VERSION EN SERVICE INCONNUE : ${was}, qui ne designe aucune version, le manifeste demande ${target.version}`);
    emit(`    releve la version qui tourne dans le journal de demarrage de l'outil avant de forcer`);
    note(
      key,
      `version en service inconnue : ${was}, qui ne designe aucune version, le manifeste demande ${target.version}. ` +
        `Relever la version qui tourne dans le journal de demarrage de l'outil, puis forcer par --force --app si la cible ne la precede pas.`,
    );
    return "rejected";
  }

  if (OPT.dryRun) return "planned";

  const backupMode: Backup = entry.backup ?? manifest.defaults.backup ?? "required";

  try {
    // Les routes de la fenetre de garde sont lues avant toute ecriture. Un
    // fgp.json qui ne les couvre pas laissait deployer, puis interrompait : l'app
    // tournait la cible sans controle, et le releve suivant la consignait.
    await readEventsSince(entry, new Date().toISOString());
    await readContainers(entry, null);

    // Un passage parti d'un lock perime ne sait pas qu'il a deja lance ce
    // deploiement. Scalingo, lui, le sait : un second lance par-dessus partirait
    // en file derriere le premier, sauvegarde comprise.
    const recent = await recentDeployments(entry, rebuild ? DEPLOYMENTS_READ : 1);
    const last = recent[0] ?? null;
    if (last && !TERMINAL.test(last.status)) {
      emit(`    deploiement ${last.id} deja en cours sur Scalingo (${last.status}), rien n'est lance`);
      return "skipped-state";
    }

    const rollout = lock.rollout?.id ?? "";
    const since = new Date().toISOString();

    // Un rebuild a l'identique ne migre rien : meme version de l'outil, meme
    // commit. Sauvegarder ne protegerait de rien, et remplacerait dans le lock
    // le point de restauration d'avant la derniere montee, celui dont on a
    // besoin quand une migration a mal tourne. Encore faut-il que ce soit bien
    // le build en service qu'on refait, ce que le lock seul ne prouve pas.
    if (rebuild) {
      const refused = rebuildRefusal(current!, recent, await readVariable(entry, entry.tool.env), target, entry.tool.env, lift);
      if (refused) {
        emit(`    ${refused.detail}, rien n'est lance`);
        if (refused.outcome === "quarantined-skip") note(key, refused.detail);
        return refused.outcome;
      }
      emit(`    rebuild a l'identique, sans sauvegarde, la derniere reste le point de restauration`);
      lock.apps[key] = {
        ...current!,
        inflight: { target, step: "deploy", since, rollout, async: OPT.async, backups: [], deployment: null, rebuild: true },
      };
      await deployNow(entry, lock, emit);
      return "started";
    }
    if (backupMode === "required") {
      emit(`    sauvegarde de la base...`);
      const backups = await startBackups(entry, emit);
      lock.apps[key] = { ...(current ?? blankEntry(entry)), inflight: { target, step: "backup", since, rollout, async: OPT.async, backups, deployment: null } };
      return "started";
    }
    emit(`    sauvegarde non disponible sur cette app, deploiement non sauvegarde`);
    lock.apps[key] = { ...(current ?? blankEntry(entry)), inflight: { target, step: "deploy", since, rollout, async: OPT.async, backups: [], deployment: null } };
    await deployNow(entry, lock, emit);
    return "started";
  } catch (e) {
    // Volontairement sans quarantaine ni ecriture de version : on ne sait pas ou
    // l'operation s'est arretee, donc le lock reste sur ce qu'il savait.
    if (current) lock.apps[key] = current;
    else delete lock.apps[key];
    emit(`    INTERROMPU : ${(e as Error).message}`);
    note(key, `interrompu : ${(e as Error).message.slice(0, 240)}`);
    return "error";
  }
}

/** Entree de lock d'une app jamais deployee par le watcher, le temps de son premier deploiement. */
const blankEntry = (entry: AppEntry): LockEntry => ({
  source: { repo: entry.source.repo, sha: "" },
  tool: { env: entry.tool.env, version: null },
  buildpacks: [],
  deployment: null,
  backup: null,
  quarantine: null,
});

/** Pose la variable de version et lance le deploiement de l'operation en vol. */
async function deployNow(entry: AppEntry, lock: Lock, emit: (line: string) => void): Promise<void> {
  const key = keyOf(entry);
  const flight = lock.apps[key].inflight!;
  if (!flight.rebuild) {
    const varState = await setVariable(entry, entry.tool.env, flight.target.version);
    if (varState !== "unchanged") emit(`    ${entry.tool.env} ${varState === "created" ? "creee" : "mise a jour"}`);
  }
  emit(`    deploiement...`);
  const deployment = await startDeploy(entry, flight.target);
  flight.step = "deploy";
  flight.since = new Date().toISOString();
  flight.deployment = deployment;
}

/** Retire l'operation en vol, et l'entree elle-meme si elle n'existait que pour elle. */
function dropFlight(lock: Lock, key: string): void {
  const entry = lock.apps[key];
  if (!entry) return;
  delete entry.inflight;
  if (entry.source.sha === "" && !entry.deployment && !entry.quarantine && !entry.backup) delete lock.apps[key];
}

/** Ce qu'une app en vol attend, pour le journal et le tableau de bord. */
export function flightLabel(flight: Pick<Inflight, "step" | "since" | "target" | "rebuild">, now = Date.now()): string {
  const what = flight.step === "backup" ? "sauvegarde" : flight.rebuild ? "rebuild a l'identique" : "deploiement";
  return `${what} en cours depuis ${elapsedSince(flight.since, now)}, cible ${flight.target.version} @ ${flight.target.sha.slice(0, 7)}`;
}

/**
 * Relit l'operation en vol d'une app et la fait avancer d'une etape.
 *
 * `waiting` tant que rien n'est conclu. Une lecture qui echoue laisse l'app en
 * vol, jusqu'a la borne de l'etape : un 502 passager ne doit pas abandonner un
 * deploiement en cours, que Scalingo menera a son terme sans nous. Un refus du
 * proxy, lui, ne passera pas tout seul.
 */
async function advanceApp(
  entry: AppEntry,
  manifest: Manifest,
  lock: Lock,
  emit: (line: string) => void,
): Promise<Outcome | "waiting"> {
  const key = keyOf(entry);
  const current = lock.apps[key];
  const flight = current.inflight!;
  // Un lock ecrit avant ce champ n'a pu etre lance que par ce mode-ci.
  const launchedAsync = flight.async ?? OPT.async;
  const bound = flight.step === "backup"
    ? (launchedAsync ? BACKUP_ASYNC_TIMEOUT_MS : BACKUP_TIMEOUT_MS)
    : (launchedAsync ? DEPLOY_ASYNC_TIMEOUT_MS : DEPLOY_TIMEOUT_MS);
  const age = Date.now() - Date.parse(flight.since);
  const giveUp = (message: string) => Object.assign(new Error(message), { giveUp: true });
  // Apres la fin du build, la garde a sa propre echeance : un passage qui conclut
  // tard, faute de ping, ne doit pas perdre le verdict a la premiere lecture ratee.
  let settleDeadline: number | null = null;

  // Tant que rien n'est ecrit sur l'app, le manifeste reprend la main : une app
  // mise en pause, ou ramenee a une autre cible pendant sa sauvegarde, n'est pas
  // deployee sur une cible que plus personne ne demande.
  if (flight.step === "backup" && (entry.paused || !sameTarget(targetOf(entry), flight.target))) {
    const why = entry.paused ? "app mise en pause" : `le manifeste demande desormais ${entry.tool.version} @ ${entry.source.sha.slice(0, 7)}`;
    dropFlight(lock, key);
    emit(`    abandonnee avant toute ecriture : ${why}`);
    return "skipped-state";
  }

  try {
    if (flight.step === "backup") {
      const states: Array<BackupRow | null> = [];
      for (const b of flight.backups) states.push(await readBackup(entry, b.addon, b.id));
      const failed = flight.backups.find((_, i) => states[i]?.status === "error");
      if (failed) throw giveUp(`sauvegarde ${failed.id} en erreur`);
      const pending = flight.backups.findIndex((_, i) => states[i]?.status !== "done");
      if (pending >= 0) {
        if (age <= bound) return "waiting";
        const b = states[pending];
        const seen = b ? `${b.status}, en vol depuis ${elapsedSince(b.created_at)}` : "absente de la liste";
        throw giveUp(`sauvegarde ${flight.backups[pending].id} non conclue apres ${elapsed(age)}, dernier statut : ${seen}`);
      }
      current.backup = { id: flight.backups[0].id, at: states[0]!.created_at };
      emit(`    sauvegarde ${flight.backups[0].id} disponible`);
      // Une ecriture ratee ne se rejoue pas comme une lecture : un POST accepte
      // dont la reponse s'est perdue empilerait un deploiement par passage.
      try {
        await deployNow(entry, lock, emit);
      } catch (e) {
        throw giveUp((e as Error).message);
      }
      return "waiting";
    }

    const dep = await readDeployment(entry, flight.deployment!.id);
    if (!TERMINAL.test(dep.status)) {
      if (age <= bound) return "waiting";
      throw giveUp(`deploiement ${dep.id} toujours en cours apres ${elapsed(age)}, statut non conclu (${dep.status})`);
    }

    // Le statut de Scalingo ne dit qu'une chose : le conteneur a repondu. La
    // fenetre de garde verifie qu'il tient.
    let failure: string | null = dep.status !== "success" ? dep.status : null;
    if (!failure) {
      const window = settleOf(entry, manifest.defaults).window;
      const finishedAt = dep.finished_at ?? dep.created_at;
      // Le build fini, attendre en --async ne coute plus rien : seule une lecture
      // qui reste impossible un jour durant interrompt l'app. Un passage enchaine
      // garde sa borne, il attend sous un job.
      settleDeadline = Date.parse(finishedAt) + window * 1000 + STARTUP_TIMEOUT_MS + (launchedAsync ? SETTLE_ASYNC_TOLERANCE_MS : bound);
      const verdict = await settleVerdict(entry, window, { created_at: dep.created_at, finished_at: finishedAt });
      if ("waiting" in verdict) {
        emit(`    ${verdict.waiting}`);
        return "waiting";
      }
      failure = verdict.failure;
    }

    // Le controle prealable ne voit qu'un buildpack que `.buildpacks` nomme.
    // Celui-ci mesure au lieu de deduire, et attrape donc aussi un retrait venu
    // d'ailleurs, d'un BUILDPACK_URL change sur Scalingo a une ligne que le
    // parseur n'a pas su lire. L'instance a deja tourne un moment sans ce que
    // le buildpack apportait : c'est le prix d'un controle qui mesure.
    const output = failure ? null : await readBuildOutput(entry, dep.id);
    const buildpacks = output === null ? [] : readBuildpackLines(output);
    failure ??= buildpacksLost(current.buildpacks, buildpacks);
    // Un echec qui suit un rebuild rate garde la suspension : seul un
    // deploiement reussi de l'app dit que la cause commune est levee.
    const suspends = Boolean(flight.rebuild || current.quarantine?.rebuild);

    if (failure) {
      dropFlight(lock, key);
      lock.apps[key] = {
        ...(lock.apps[key] ?? blankEntry(entry)),
        backup: current.backup,
        quarantine: {
          target: flight.target,
          reason: failure,
          at: new Date().toISOString(),
          deploymentId: dep.id,
          ...(suspends ? { rebuild: true as const } : {}),
        },
      };
      emit(`    ECHEC (${failure}), mise en quarantaine`);
      note(
        key,
        suspends
          ? `${flight.rebuild ? "rebuild a l'identique" : "deploiement"} en echec (${failure}), mise en quarantaine. Les rebuilds par age ` +
              `sont suspendus sur tout le parc tant qu'un deploiement de cette app n'a pas reussi : --rebuild --app ` +
              `une fois la cause levee, ou une montee de version.`
          : `deploiement en echec (${failure}), mise en quarantaine.`,
      );
      return "failed";
    }

    // Un releve vide vaut journal illisible, pas app sans buildpack. L'ecrire
    // tel quel effacerait ce que le lock savait, et le controle prealable du
    // passage suivant, qui part de ce releve, ne regarderait plus rien : un
    // journal illisible desarmait le garde pour cette app.
    //
    // Sous le bloc d'echec, et non au-dessus : plus haut, un echec de la
    // fenetre de garde passait ici avec un releve vide parce que personne ne
    // l'avait lu, et l'echeance annoncait un journal illisible qui n'avait
    // jamais ete ouvert.
    const known = buildpacks.length > 0 ? buildpacks : current.buildpacks;
    if (buildpacks.length === 0 && known.length > 0) {
      warn(key, `journal du build illisible, releve de buildpacks du deploiement precedent conserve`);
    }

    lock.apps[key] = {
      source: { repo: entry.source.repo, sha: flight.target.sha },
      tool: { env: entry.tool.env, version: flight.target.version },
      buildpacks: known,
      deployment: { id: dep.id, status: dep.status, at: dep.created_at },
      build: buildOf(dep.id, flight.target.version, dep.stack_base_image, output),
      backup: current.backup,
      quarantine: null,
    };
    emit(`    succes`);
    return flight.rebuild ? "rebuilt" : "deployed";
  } catch (e) {
    const err = e as Error & { giveUp?: boolean; outOfScope?: boolean };
    const patient = settleDeadline !== null ? Date.now() <= settleDeadline : age <= bound;
    if (!err.giveUp && !err.outOfScope && patient) {
      emit(`    lecture impossible, l'app reste en vol : ${err.message.slice(0, 240)}`);
      return "waiting";
    }
    // Volontairement sans quarantaine ni ecriture de version : on ne sait pas ou
    // l'operation s'est arretee, donc le lock reste sur ce qu'il savait.
    dropFlight(lock, key);
    // Sauf pour un rebuild parti : son build peut echouer sans que personne le
    // voie, et le releve suivant prendrait l'app pour jamais deployee, donc a
    // sauvegarder, remplacant le point de restauration d'avant la derniere
    // montee. La quarantaine attend le verdict de Scalingo sur ce deploiement,
    // et suspend les rebuilds par age d'ici la.
    if (flight.rebuild && flight.deployment) {
      lock.apps[key] = {
        ...lock.apps[key],
        quarantine: {
          target: flight.target,
          reason: LOST_VERDICT,
          at: new Date().toISOString(),
          deploymentId: flight.deployment.id,
          rebuild: true,
        },
      };
    }
    emit(`    INTERROMPU : ${err.message}`);
    note(
      key,
      flight.rebuild && flight.deployment
        ? `rebuild interrompu : ${err.message.slice(0, 240)}. Quarantaine jusqu'au verdict de Scalingo sur ${flight.deployment.id}, rebuilds par age suspendus d'ici la.`
        : `interrompu : ${err.message.slice(0, 240)}`,
    );
    return "error";
  }
}

// ---------------------------------------------------------------- deploiement en cours

/** Ce que l'eclaireur d'un deploiement a etabli jusqu'ici. */
export type ScoutState = Pick<Rollout, "scout" | "scoutPassed" | "interruptedScouts" | "stopped">;

/**
 * Ce que l'issue d'une app change au role d'eclaireur, tant qu'aucun n'est passe.
 *
 * L'eclaireur passe seul et bloque la suite en cas d'echec : rien ne sert de
 * mener six deploiements de front si la cible elle-meme est mauvaise. Une fois
 * qu'une app est passee, les autres sont independantes et peuvent avancer
 * ensemble, leurs bases etant separees et leur ordre sans importance.
 *
 * Une interruption ne dit rien de la cible, contrairement a un echec. Les
 * confondre laissait une base lente sur la premiere app figer tout le parc,
 * alors que les bases des suivantes n'ont rien a voir avec elle : l'app
 * suivante reprend donc le role. Passe deux interruptions d'affilee, ce n'est
 * plus une app qui est en cause mais l'acces a Scalingo, et continuer brulerait
 * le delai de chacune des suivantes pour le redecouvrir.
 */
export function scoutAfter(state: ScoutState, key: string, outcome: Outcome): ScoutState {
  if (state.scoutPassed || state.stopped) return state;
  switch (outcome) {
    case "deployed":
      return { ...state, scout: key, scoutPassed: true, interruptedScouts: 0 };
    case "failed":
      return { ...state, scout: key, stopped: `echec sur l'eclaireur ${key}` };
    case "error": {
      const interruptedScouts = state.interruptedScouts + 1;
      return {
        ...state,
        scout: null,
        interruptedScouts,
        stopped:
          interruptedScouts >= MAX_INTERRUPTED_SCOUTS
            ? `${interruptedScouts} eclaireurs interrompus d'affilee, acces a Scalingo en cause`
            : null,
      };
    }
    case "started":
      return { ...state, scout: key };
    // Un rebuild reussi prouve que Scalingo repond, pas que la cible d'une
    // montee tient : il ne l'a pas essayee. L'app suivante prend le role.
    case "rebuilt":
      return { ...state, scout: null, interruptedScouts: 0 };
    // Une lecture qui passe ne dit pas qu'une ecriture passerait.
    case "paused":
      return state;
    // Une app menee a son terme prouve que Scalingo repond, et rompt la serie.
    default:
      return { ...state, interruptedScouts: 0 };
  }
}

/**
 * Empreinte de ce qu'un passage ordinaire demande : la portee, le forcage et
 * les cibles des apps hors pause. Deux passages qui demandent la meme chose
 * poursuivent le meme deploiement ; un manifeste qui a change en ouvre un autre,
 * avec son propre eclaireur, comme un nouveau passage le faisait.
 */
export function rolloutFingerprint(
  apps: readonly AppEntry[],
  filter: string | null,
  force: boolean,
  rebuild = false,
): string {
  const scope = apps
    .filter((e) => !e.paused && (!filter || e.app.includes(filter)))
    .map((e) => [keyOf(e), e.source.sha, e.tool.version]);
  // `rebuild` n'entre que s'il est vrai : l'empreinte d'un deploiement ouvert
  // sans lui ne change pas, et une reprise ne le croit pas derive.
  const asked = rebuild ? [filter, force, scope, true] : [filter, force, scope];
  return createHash("sha256").update(JSON.stringify(asked)).digest("hex").slice(0, 16);
}

/**
 * Vrai quand le lock dit l'app deja a sa cible, sans quarantaine ni forcage :
 * le passage ne peut que la laisser en l'etat ou refaire son build.
 */
const atRestOnTarget = (entry: AppEntry, lock: Lock): boolean => {
  const current = lock.apps[keyOf(entry)];
  return (
    !OPT.force &&
    current?.deployment?.status === "success" &&
    !current.quarantine &&
    current.source.sha === entry.source.sha &&
    current.tool.version === entry.tool.version
  );
};

const rolloutScope = (manifest: Manifest, rollout: Rollout) =>
  manifest.apps.filter((e) => !rollout.filter || e.app.includes(rollout.filter));

const inFlight = (lock: Lock) => Object.entries(lock.apps).filter(([, v]) => v.inflight);

// Ce que les passages d'un deploiement referme pendant ce run n'ont pas mene a
// bien, a reporter au tableau de bord avec ce que ce run a constate lui-meme.
const closedNotes: Array<{ key: string; detail: string }> = [];
const sameNote = (a: { key: string; detail: string }, b: { key: string; detail: string }) => a.key === b.key && a.detail === b.detail;

/** Ajoute a `into` ce qui n'y figure pas encore. */
function mergeNotes(into: Array<{ key: string; detail: string }>, from: ReadonlyArray<{ key: string; detail: string }>): void {
  for (const n of from) if (!into.some((m) => sameNote(m, n))) into.push(n);
}

type PassTally = Record<Outcome, number>;

/**
 * Un passage : fait avancer ce qui est en vol, ouvre au besoin un deploiement,
 * lance ce que le budget permet, et referme le deploiement quand il ne reste
 * rien. Rend vrai si un deploiement s'est referme pendant le passage.
 *
 * Une reprise (`resume`) n'ouvre jamais de deploiement : elle mene a son terme
 * celui qui est ouvert, sans plus. Un eclaireur en echec ne se rejoue donc sur
 * l'app suivante qu'au passage ordinaire d'apres, comme avant, et non a chaque
 * ping.
 */
async function runPass(
  manifest: Manifest,
  lock: Lock,
  token: string,
  tally: PassTally,
  resume: boolean,
): Promise<boolean> {
  const flying = inFlight(lock);
  if (flying.length > 0) log(`EN COURS\n`);
  for (const [key, held] of flying) {
    const entry = manifest.apps.find((e) => keyOf(e) === key);
    const flight = held.inflight!;
    if (!entry) {
      log(`  ${key} : en vol mais absente du manifeste, abandonnee sans verdict`);
      dropFlight(lock, key);
      continue;
    }
    const lines = [`  ${key} : ${flightLabel(flight)}`];
    const outcome = await advanceApp(entry, manifest, lock, (l) => lines.push(l));
    log(lines.join("\n"));
    if (outcome === "waiting") continue;
    tally[outcome]++;
    const rollout = lock.rollout;
    if (rollout && flight.rollout === rollout.id) {
      if (!rollout.settled.includes(key)) rollout.settled.push(key);
      if (outcome === "rebuilt" && !rollout.rebuildPassed) {
        rollout.rebuildPassed = true;
        log(`\nRebuild reussi, chaine de build saine : les rebuilds suivants avancent ${DEPLOY_CONCURRENCY} de front.`);
      }
      if (rollout.scout === key) settleScout(rollout, key, outcome);
    }
  }

  if (!resume) {
    const fingerprint = rolloutFingerprint(manifest.apps, OPT.appFilter, OPT.force, OPT.rebuild);
    const open = lock.rollout;
    const ownFlights = open ? inFlight(lock).some(([, v]) => v.inflight!.rollout === open.id) : false;
    if (!open || open.fingerprint !== fingerprint || (open.stopped && !ownFlights)) {
      if (open && open.fingerprint !== fingerprint && !open.stopped) {
        log(`\nLe manifeste ou la portee ont change depuis l'ouverture du deploiement en cours : un nouveau prend la suite, avec son eclaireur.`);
      }
      lock.rollout = {
        id: new Date().toISOString(),
        fingerprint,
        filter: OPT.appFilter,
        force: OPT.force,
        ...(OPT.rebuild ? { rebuild: true as const } : {}),
        scout: null,
        scoutPassed: false,
        interruptedScouts: 0,
        stopped: null,
        settled: [],
      };
    }
  }

  const rollout = lock.rollout;
  // Une reprise poursuit le deploiement tel qu'il a ete ouvert. Un manifeste
  // qui a change depuis demande un nouvel eclaireur, que seul un passage
  // ordinaire designe : la reprise ne lance alors plus rien.
  const drifted = rollout !== null && rollout !== undefined && resume &&
    rolloutFingerprint(manifest.apps, rollout.filter, rollout.force, rollout.rebuild ?? false) !== rollout.fingerprint;
  if (drifted) log(`\nLe manifeste a change depuis l'ouverture du deploiement : la suite attend le prochain passage ordinaire.`);
  if (rollout && !rollout.stopped && !drifted) {
    // Le forcage vaut pour le deploiement qui l'a demande, et pour lui seul :
    // une reprise relancee par un ping ne porte aucune option.
    OPT.force = rollout.force;
    OPT.rebuild = rollout.rebuild ?? false;
    let header = false;
    for (const entry of rolloutScope(manifest, rollout)) {
      const key = keyOf(entry);
      if (lock.apps[key]?.inflight || rollout.settled.includes(key)) continue;
      if (rollout.stopped) break;
      // L'eclaireur passe seul, y compris face aux operations d'un deploiement
      // precedent encore en vol : sinon deux apps porteraient une cible sans
      // verdict, et le plafond de trois de front sauterait.
      //
      // Apres un rebuild reussi, les rebuilds se menent de front entre eux : la
      // chaine de build est saine, et un par un la premiere nuit ou tout le parc
      // a l'age, un job enchaine tiendrait le verrou des heures. Une montee
      // attend toujours son eclaireur, seule.
      let alongside = false;
      if (!rollout.scoutPassed) {
        const flights = inFlight(lock);
        if (flights.length > 0) {
          alongside =
            Boolean(rollout.rebuildPassed) &&
            flights.length < DEPLOY_CONCURRENCY &&
            flights.every(([, v]) => v.inflight!.rebuild) &&
            atRestOnTarget(entry, lock);
          if (!alongside) break;
        }
      } else if (inFlight(lock).length >= DEPLOY_CONCURRENCY) break;

      if (!header) {
        log(`\nAPPLICATION`);
        log(rollout.scoutPassed ? `eclaireur passe, ${DEPLOY_CONCURRENCY} de front au plus\n` : `eclaireur a designer, une app a la fois\n`);
        header = true;
      }
      const lines: string[] = [];
      const outcome = await launchApp(entry, manifest, lock, token, (l) => lines.push(l));
      log(lines.join("\n"));
      tally[outcome]++;
      if (outcome !== "started") rollout.settled.push(key);
      if (!rollout.scoutPassed && !alongside) settleScout(rollout, key, outcome);
    }
  }

  if (!lock.rollout) return false;
  const open = lock.rollout;
  const ownFlights = inFlight(lock).some(([, v]) => v.inflight!.rollout === open.id);
  const remaining = open.stopped
    ? []
    : rolloutScope(manifest, open).filter((e) => !open.settled.includes(keyOf(e)) && !lock.apps[keyOf(e)]?.inflight);
  if (ownFlights || remaining.length > 0) return false;
  log(open.stopped ? `\nDeploiement arrete : ${open.stopped}.` : `\nDeploiement termine.`);
  closedNotes.push(...(open.notes ?? []));
  lock.rollout = null;
  return true;
}

/** Applique au deploiement en cours le verdict d'eclaireur d'une app, et le dit. */
function settleScout(rollout: Rollout, key: string, outcome: Outcome): void {
  const before = rollout.interruptedScouts;
  Object.assign(rollout, scoutAfter(rollout, key, outcome));
  if (outcome === "failed") log(`\nEchec sur l'eclaireur, la vague s'arrete ici.`);
  if (outcome === "deployed") log(`\nEclaireur passe, les suivantes avancent ${DEPLOY_CONCURRENCY} de front.`);
  if (outcome === "error" && rollout.interruptedScouts > before) {
    log(
      rollout.stopped
        ? `\n${rollout.interruptedScouts} eclaireurs interrompus d'affilee, acces a Scalingo en cause, la vague s'arrete ici.`
        : `\nOperation interrompue sur ${key}, l'app suivante prend le role d'eclaireur.`,
    );
  }
}

/**
 * Rend compte de ce qui va mal, pour que le workflow en fasse une issue.
 *
 * La chaine tourne desormais seule, la nuit : un echec ou une quarantaine
 * n'etait connu de personne avant que quelqu'un pense a ouvrir les executions.
 * Le fichier n'est ecrit que s'il y a matiere, son absence valant "tout va
 * bien" et servant au workflow a refermer une issue devenue sans objet.
 */
/**
 * Ce que le tableau de bord doit savoir en plus du lock : ce qui est disponible
 * en amont. Renovate le sait aussi, mais il ne le dit que pour ce qu'il suit et
 * sous forme de pull requests ; le tableau de bord doit l'afficher meme quand
 * aucune montee n'est en cours.
 */
const ghHeaders = () => {
  const h: Record<string, string> = { Accept: "application/vnd.github+json" };
  if (process.env.GITHUB_TOKEN) h.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return h;
};

async function ghJson<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(`https://api.github.com${path}`, { headers: ghHeaders() });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

const releasesCache = new Map<string, string[]>();

/** Derniere release publiee dans la ligne de la version donnee, si elle est plus recente. */
async function latestInLine(upstream: Upstream, version: string | null): Promise<string | null> {
  if (!version) return null;
  let tags = releasesCache.get(upstream.repo);
  if (!tags) {
    const rel = await ghJson<Array<{ tag_name: string; draft: boolean; prerelease: boolean }>>(
      `/repos/${upstream.repo}/releases?per_page=100`,
    );
    tags = (rel ?? []).filter((r) => !r.draft && !r.prerelease).map((r) => r.tag_name);
    releasesCache.set(upstream.repo, tags);
  }
  const current = parseSemver(version);
  if (!current) return null;
  let best: { tag: string; v: number[] } | null = null;
  for (const name of tags) {
    const tag = versionOfTag(upstream, name);
    const v = tag === null ? null : parseSemver(tag);
    if (!v || compareLines(v, current, upstream.line) !== 0) continue;
    if (!best || cmpVersion(v, best.v) > 0) best = { tag: tag!, v };
  }
  if (!best) return null;
  return cmpVersion(best.v, current) > 0 ? best.tag : null;
}

const headCache = new Map<string, string | null>();

/**
 * Sha de tete d'une branche, ou null si la branche est introuvable.
 *
 * Le garde de forme ne peut pas se declencher dans une execution arrivee
 * jusqu'ici, les deux valeurs venant du manifeste que loadManifest valide avant
 * tout. Il tient la promesse qu'aucune URL n'est batie sans controle, et c'est
 * pour ca qu'il n'annonce rien : une echeance inatteignable n'informe personne.
 */
async function branchHead(repo: string, branch: string): Promise<string | null> {
  const key = `${repo}#${branch}`;
  if (headCache.has(key)) return headCache.get(key)!;
  if (!isRepoRef(repo) || !isBranchRef(branch)) return null;
  const b = await ghJson<{ commit: { sha: string } }>(`/repos/${repo}/branches/${branch}`);
  const sha = b?.commit?.sha ?? null;
  headCache.set(key, sha);
  return sha;
}

const movedSinceCache = new Map<string, string | null>();

/**
 * Sha de tete d'un buildpack s'il a bouge depuis la date donnee.
 *
 * Les buildpacks ne sont pas epingles : chaque build reprend la tete de leur
 * branche par defaut. Savoir qu'ils ont bouge depuis le dernier deploiement est
 * la seule facon de voir qu'un redeploiement changerait quelque chose.
 *
 * Le nom du depot vient du journal de build, releve par readBuildpacks, qui
 * rend l'URL brute quand elle ne designe pas GitHub. Une telle entree n'est pas
 * une anomalie mais une ligne de `.buildpacks` qui pointe ailleurs : elle ne
 * s'annonce donc pas, elle se dit dans le tableau de bord, qui ne la lie plus.
 */
async function buildpackMovedSince(repo: string, since: string | null): Promise<string | null> {
  if (!since || !isRepoRef(repo)) return null;
  const key = `${repo}#${since}`;
  if (movedSinceCache.has(key)) return movedSinceCache.get(key)!;
  const commits = await ghJson<Array<{ sha: string }>>(
    `/repos/${repo}/commits?since=${encodeURIComponent(since)}&per_page=1`,
  );
  const sha = commits && commits.length > 0 ? commits[0].sha : null;
  movedSinceCache.set(key, sha);
  return sha;
}

const appUrl = (e: AppEntry) => `https://dashboard.scalingo.com/apps/${e.region}/${e.app}`;

/**
 * Rend une valeur relevee sur la plateforme posable dans une cellule du
 * tableau de bord, **entre accents graves**. La barre verticale couperait la
 * ligne et l'accent grave fermerait le code, et ce qui suit passerait pour du
 * markdown : ces valeurs sortent du journal de build, personne ne les a
 * declarees, et un `#[x](http://...)` sur une ligne de `.buildpacks` arrive
 * jusqu'au corps de l'issue. Hors code, retirer ces deux caracteres ne suffit
 * donc pas.
 */
const inCell = (value: string) => value.replace(/[|`]/g, "").slice(0, 120);

/**
 * Lien vers l'annonce Scalingo de cette version precise.
 *
 * Le changelog expose une ancre par version, de la forme
 * `#changelog-databases-postgresql-16-15-0-1`. Elle n'existe que pour les
 * versions annoncees : pour une version plus ancienne, le lien ouvre le
 * changelog sans se positionner, ce qui reste utilisable. Le moteur de la base
 * est celui de l'addon releve. Sans releve (acces refuse, blob absent), on
 * suppose PostgreSQL, seul moteur que init pilote.
 */
const databaseLink = (v: string, engine: string | null | undefined) =>
  `[${v}](https://doc.scalingo.com/changelog#changelog-databases-${engine ?? "postgresql"}-${v.replace(/\./g, "-")})`;

/** Version liee a son annonce, quand on sait ou l'amont les publie. */
const releaseLink = (upstream: Upstream | null, v: string) =>
  upstream ? `[${v}](https://github.com/${upstream.repo}/releases/tag/${encodeURIComponent(tagOfVersion(upstream, v))})` : v;

const SEVERITY_RANK = ["low", "medium", "high", "critical"];
const SEVERITY_LABEL: Record<string, string> = {
  low: "faible",
  medium: "moyenne",
  high: "élevée",
  critical: "critique",
};
const severityLabel = (s: string | null) => (s ? (SEVERITY_LABEL[s] ?? s) : null);

/** La plus grave des gravites annoncees, celle qui qualifie la ligne. */
const worstSeverity = (hits: readonly AdvisoryHit[]): string | null =>
  hits.reduce<string | null>(
    (worst, h) =>
      h.severity && (!worst || SEVERITY_RANK.indexOf(h.severity) > SEVERITY_RANK.indexOf(worst))
        ? h.severity
        : worst,
    null,
  );

// Au-dela, la cellule devient illisible et n'apporte plus rien : le detail de
// chaque avis est de toute facon dans la section d'intervention.
const ADVISORIES_SHOWN = 3;

const stateOf = (e: AppEntry, known: LockEntry | undefined) => {
  const reached = known?.tool.version === e.tool.version && known?.source.sha === e.source.sha;
  if (e.paused) return reached ? "en pause, conforme" : "en pause, en écart";
  return known?.quarantine ? "quarantaine" : reached ? "conforme" : "en écart";
};

/**
 * Une section par outil, dans l'ordre ou il apparait dans le manifeste : les
 * versions et leurs releases n'ont de sens qu'entre instances du meme outil.
 */
export async function describeTools(targets: AppEntry[], lock: Lock): Promise<string[]> {
  const lines: string[] = [];
  for (const env of new Set(targets.map((e) => e.tool.env))) {
    lines.push(`## ${toolName(env)}`, "");
    lines.push("| App | Version | Mise à jour ? | Dépôt | Mise à jour ? | État |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const entry of targets.filter((e) => e.tool.env === env)) {
      const key = keyOf(entry);
      const known = lock.apps[key];
      const version = known?.tool.version ?? entry.tool.version;
      const upstream = upstreamOf(entry.tool);
      const release = (v: string) => releaseLink(upstream, v);
      const available = upstream ? await latestInLine(upstream, version) : null;
      const head = await branchHead(entry.source.repo, entry.source.branch);
      const sha = known?.source.sha ?? entry.source.sha;
      const repoUrl = `https://github.com/${entry.source.repo}`;

      let sourceUpdate = "non";
      if (head === null) {
        sourceUpdate = `branche \`${entry.source.branch}\` introuvable`;
      } else if (known && known.source.repo !== entry.source.repo) {
        sourceUpdate = `dépôt changé, ${known.source.repo} déployé`;
      } else if (head !== sha) {
        sourceUpdate = `[\`${head.slice(0, 7)}\`](${repoUrl}/commit/${head})`;
      }

      lines.push(
        `| [${entry.app}](${appUrl(entry)}) ` +
          `| ${version ? release(version) : "non epinglee"} ` +
          `| ${!upstream ? "amont inconnu" : available ? release(available) : "non"} ` +
          `| [${entry.source.repo}@${entry.source.branch}](${repoUrl}/tree/${entry.source.branch}) ([\`${sha.slice(0, 7)}\`](${repoUrl}/commit/${sha})) ` +
          `| ${sourceUpdate} | ${stateOf(entry, known)} |`,
      );
    }
    lines.push("");
  }
  return lines;
}

async function writeIncident(lock: Lock, targets: AppEntry[]): Promise<void> {
  const quarantined = targets
    .map((e) => [keyOf(e), lock.apps[keyOf(e)]] as const)
    .filter(([, v]) => v?.quarantine);

  const broken = problems.length;
  const fixable = fixableAdvisories();
  const nothingToReport =
    broken === 0 &&
    quarantined.length === 0 &&
    warnings.length === 0 &&
    security.length === 0 &&
    fixable.length === 0;

  const lines: string[] = await describeTools(targets, lock);

  lines.push("## Avis de sécurité amont", "");
  lines.push("| App | Version | Avis | Correctif | État |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const entry of targets) {
    const key = keyOf(entry);
    const upstream = upstreamOf(entry.tool);
    const seen = observedAdvisories.get(key);
    const version = seen?.version ?? lock.apps[key]?.tool.version ?? entry.tool.version;
    const verdict = seen?.verdict ?? null;
    const blind = verdict && verdict.unreadable.length > 0 ? `, ${verdict.unreadable.length} plage(s) illisible(s)` : "";

    let advice = "";
    if (!upstream) advice = "amont inconnu";
    else if (!seen) advice = "non relevés";
    else if (!verdict) advice = seen.missing!;
    else if (verdict.hits.length === 0) advice = `aucun${blind}`;
    else {
      const shown = verdict.hits
        .slice(0, ADVISORIES_SHOWN)
        .map((h) => `[${h.ghsa}](${h.url})`)
        .join(", ");
      const rest = verdict.hits.length - ADVISORIES_SHOWN;
      const gravity = severityLabel(worstSeverity(verdict.hits));
      advice = `${gravity ? `${gravity}, ` : ""}${shown}${rest > 0 ? ` et ${rest} autre(s)` : ""}${blind}`;
    }

    let fix = "";
    if (verdict && verdict.hits.length > 0) {
      fix = verdict.fix ? releaseLink(upstream, verdict.fix) : "aucun atteignable dans sa ligne";
      // Le correctif existe mais rien ne le posera : le dire ici, sinon la
      // colonne promet une montee que --propose-security n'ouvrira pas.
      if (verdict.fix && seen?.paused) fix += " (en pause, non proposé)";
    }

    let state = "";
    if (!upstream) state = "";
    else if (!seen) state = "non relevé";
    else if (!verdict) state = "sans verdict";
    else if (verdict.hits.length > 0) state = `${seen.paused ? "en pause, " : ""}affectée`;
    else if (verdict.unreadable.length > 0) state = "plage illisible";
    else state = "indemne";

    lines.push(
      `| [${entry.app}](${appUrl(entry)}) ` +
        `| ${releaseLink(upstream, version)} | ${advice} | ${fix} | ${state} |`,
    );
  }
  lines.push("");
  lines.push("Avis lus sur le dépôt amont de l'outil, comparés à la version que le lock dit en service.", "");

  lines.push("## Bases de données", "");
  lines.push("| App | Version | Mise à jour ? | État |");
  lines.push("| --- | --- | --- | --- |");
  for (const entry of targets) {
    const key = keyOf(entry);
    const observed = observedDatabases.get(key);
    const declared = entry.database?.version;
    if (!observed && !declared) {
      lines.push(`| [${entry.app}](${appUrl(entry)}) | non pilotée | | |`);
      continue;
    }
    const v = observed?.version ?? declared!;
    const nextVersion = observed?.nextVersion ?? null;
    const heldBack =
      nextVersion && crossesMajor(v, nextVersion) && entry.database?.major !== "allowed";
    lines.push(
      `| [${entry.app}](${appUrl(entry)}/resources) ` +
        `| ${databaseLink(v, observed?.engine)}${observed ? "" : " (déclarée, non relevée)"} ` +
        `| ${nextVersion ? `${databaseLink(nextVersion, observed?.engine)}${heldBack ? " (majeure retenue)" : ""}` : "non"} ` +
        `| ${entry.paused ? "en pause, " : ""}${observed ? "relevée" : "non relevée"} |`,
    );
  }
  lines.push("");

  lines.push("## Buildpacks", "");
  lines.push("| App | Buildpack | Mise à jour ? | État |");
  lines.push("| --- | --- | --- | --- |");
  for (const entry of targets) {
    const known = lock.apps[keyOf(entry)];
    if (!known || known.buildpacks.length === 0) {
      lines.push(`| [${entry.app}](${appUrl(entry)}) | inconnus | | pas de build relevé |`);
      continue;
    }
    for (const bp of known.buildpacks) {
      // Ce nom vient du journal de build, pas d'une declaration : hors forme
      // owner/name il ne designe aucun depot GitHub, et le lier produisait un
      // lien mort. Il entre de surcroit dans le corps d'une issue, ou une
      // parenthese referme le lien et laisse passer le reste, et une barre
      // verticale coupe la ligne du tableau. L'appel, lui, se garde tout seul.
      const onGitHub = isRepoRef(bp.repo);
      const moved = await buildpackMovedSince(bp.repo, known.deployment?.at ?? null);
      const name = onGitHub ? `[${bp.repo}](https://github.com/${bp.repo})` : `\`${inCell(bp.repo)}\``;
      const update = !onGitHub
        ? "hors GitHub, non vérifiable"
        : moved
          ? `[\`${moved.slice(0, 7)}\`](https://github.com/${bp.repo}/commit/${moved})`
          : "non";
      lines.push(
        `| [${entry.app}](${appUrl(entry)}) ` +
          `| ${name}${bp.ref ? `@\`${inCell(bp.ref)}\`` : ""} ` +
          `| ${update} ` +
          `| ${bp.ref ? "épinglé" : "suit sa branche"} |`,
      );
    }
  }
  lines.push("");

  const suspendedBy = rebuildSuspendedBy(lock, targets);
  lines.push("## Runtimes", "");
  lines.push("| App | Composant | En service | Un rebuild installerait | Dernier build | État |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const entry of targets) {
    const key = keyOf(entry);
    const known = lock.apps[key];
    const rows = observedRuntimes.get(key);
    if (!known?.build || !rows) {
      lines.push(`| [${entry.app}](${appUrl(entry)}) | inconnus | | | | pas de build réussi relevé |`);
      continue;
    }
    // Le dernier deploiement peut etre un echec posterieur au build en service :
    // sa date n'est alors pas celle de ce build.
    const at = known.deployment?.at.slice(0, 10) ?? "";
    const built = known.deployment?.id === known.build.deployment ? at : `avant le ${at}`;
    for (const r of rows) {
      const shown = (v: string | null, image: boolean) => (v ? `\`${inCell(image ? shortImage(v) : v)}\`` : "");
      const image = r.component === "pile";
      const next = r.state === "sans verdict" ? inCell(r.next ?? "") : r.state === "relevé" ? "non prévu" : shown(r.next, image);
      lines.push(
        `| [${entry.app}](${appUrl(entry)}) | ${inCell(r.component)} | ${shown(r.installed, image) || "non relevée"} ` +
          `| ${next} | ${built} | ${entry.paused ? "en pause, " : ""}${r.state} |`,
      );
    }
  }
  lines.push("");
  lines.push(
    `Un build de plus de ${REBUILD_AFTER_DAYS} jours est refait à l'identique par la réconciliation.` +
      (suspendedBy ? ` Suspendu : le dernier a échoué sur ${suspendedBy}.` : ""),
    "",
  );

  // Hors du marqueur : un deploiement qui avance n'est pas un changement d'etat,
  // et le tableau le dit sans faire sonner l'equipe a chaque etape.
  const flying = Object.entries(lock.apps).filter(([, v]) => v.inflight);
  if (flying.length > 0 || lock.rollout) {
    lines.push("## Déploiement en cours", "");
    if (lock.rollout?.stopped) lines.push(`Arrêté : ${lock.rollout.stopped}.`, "");
    if (flying.length === 0) lines.push("Aucune application en vol.");
    for (const [key, v] of flying) lines.push(`- **${key}** : ${flightLabel(v.inflight!)}`);
    lines.push("");
  }

  // Au tag qui tourne, sans verifier qu'il existe : contrairement au $schema
  // qu'init ecrit une fois chez le parc, ce rapport est reecrit a chaque
  // passage, et le seul tag absent est celui d'un passage depuis une main non
  // publiee, c'est-a-dire l'integration continue du moteur. Pose avant le
  // marqueur, ce lien reste hors des notifications, qui ne portent que ce qui
  // le suit.
  const { slug, version } = toolRef();
  lines.push(
    `[Vocabulaire des états et méthode des relevés](https://github.com/${slug}/blob/${version}/FEATURES.md#10-tableau-de-bord)`,
    "",
  );

  // Marqueur lu par le workflow pour decider s'il previent l'equipe. Se fonder
  // sur le texte rendu ne tient pas : les tableaux bougent des qu'une version
  // parait en amont, ce qui n'est pas un changement d'etat. Tout ce qui le suit
  // demande une intervention, et c'est ce que porte la notification.
  lines.push(`<!-- etat: ${nothingToReport ? "sain" : "intervention"} -->`, "");
  if (!nothingToReport) lines.push("## Ce qui demande une intervention", "");

  if (security.length > 0) {
    lines.push(`### Faille activement exploitee`, "");
    for (const { key, detail } of security) lines.push(`- **${key}** : ${detail}`);
    lines.push("", "Monter la version sans attendre le delai de decantation.", "");
  }
  if (fixable.length > 0) {
    lines.push(`### Avis de sécurité amont`, "");
    for (const [key, a] of fixable) {
      lines.push(`- **${key}** : ${a.version} vers ${a.verdict!.fix}`);
      for (const h of a.verdict!.hits) {
        const gravity = severityLabel(h.severity);
        lines.push(
          `  - [${h.ghsa}](${h.url})${h.cve ? ` (${h.cve})` : ""}${gravity ? `, ${gravity}` : ""}` +
            `${h.summary ? ` : ${h.summary.split("\n")[0].slice(0, 160)}` : ""}`,
        );
      }
    }
    lines.push("", "La pull request qui fait avancer le manifeste est ouverte par `propose-security`.", "");
  }
  if (broken > 0) {
    lines.push(`${broken} application(s) n'ont pas abouti :`, "");
    for (const { key, detail } of problems) lines.push(`- **${key}** : ${detail}`);
    lines.push("");
  }
  if (quarantined.length > 0) {
    lines.push(`${quarantined.length} application(s) en quarantaine :`, "");
    for (const [key, entry] of quarantined) {
      const q = entry!.quarantine!;
      lines.push(
        `- **${key}** depuis le ${q.at.slice(0, 10)}, cible ` +
          `${q.target.version ?? "non epinglee"} @ ${q.target.sha.slice(0, 7)}` +
          `${q.rebuild ? ", rebuilds par âge suspendus" : ""}`,
        `  > ${q.reason.split("\n")[0].slice(0, 300)}`,
      );
    }
    lines.push("", "Corriger le manifeste, ou relancer avec `--force` une fois la cause levee.");
    if (quarantined.some(([, v]) => v!.quarantine!.rebuild)) {
      lines.push(
        "Une quarantaine qui suspend les rebuilds se lève par `--rebuild --app`, sans sauvegarde, quand sa cible est le build en service. " +
          "`--force` sauvegarderait et remplacerait le point de restauration d'avant la dernière montée.",
      );
    }
    lines.push("");
  }

  if (warnings.length > 0) {
    lines.push(`${warnings.length} echeance(s) a prevoir :`, "");
    for (const { key, detail } of warnings) lines.push(`- **${key}** : ${detail}`);
    lines.push("");
  }
  writeFileSync(outFile(paths, INCIDENT_FILE), lines.join("\n") + "\n");
}

/**
 * Confronte les versions en service aux failles activement exploitees.
 *
 * On ne regarde que le catalogue KEV de la CISA, qui ne retient que ce qui est
 * exploite dans la nature, et non l'ensemble des CVE d'un produit. C'est
 * volontaire : une faille theorique ne justifie pas de court-circuiter le delai
 * de decantation, une faille exploitee si. Deux entrees concernent Metabase
 * aujourd'hui, la ou le produit en compte des centaines : le signal reste rare,
 * donc il veut dire quelque chose quand il se declenche.
 *
 * Les deux sources sont publiques et sans authentification.
 */
const KEV_URL = "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json";
const NVD_URL = "https://services.nvd.nist.gov/rest/json/cves/2.0";

async function fetchJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function exploitedRangesFor(product: string): Promise<
  Array<{ cve: string; name: string; since: string; ranges: Range[] }>
> {
  // La cle est declaree optionnelle parce que rien ne garantit sa presence :
  // fetchJson n'ecarte que les reponses en erreur, et un 200 sans elle faisait
  // lever .filter. L'exception remontait jusqu'a main() et emportait l'ecriture
  // du rapport, apres que la vague avait deja deploye. La reponse du NVD juste
  // en dessous est gardee de bout en bout, celle-ci ne l'etait pas.
  const kev = await fetchJson<{
    vulnerabilities?: Array<{ cveID: string; vendorProject: string; product: string; vulnerabilityName: string; dateAdded: string }>;
  }>(KEV_URL);
  if (!kev?.vulnerabilities) return [];

  const needle = product.toLowerCase();
  const matching = kev.vulnerabilities.filter(
    (v) => `${v.vendorProject} ${v.product}`.toLowerCase().includes(needle),
  );

  const out: Array<{ cve: string; name: string; since: string; ranges: Range[] }> = [];
  for (const v of matching) {
    const nvd = await fetchJson<{
      vulnerabilities: Array<{ cve: { configurations?: Array<{ nodes: Array<{ cpeMatch: Array<Record<string, string>> }> }> } }>;
    }>(`${NVD_URL}?cveId=${encodeURIComponent(v.cveID)}`);
    const ranges: Range[] = [];
    for (const cfg of nvd?.vulnerabilities?.[0]?.cve?.configurations ?? []) {
      for (const node of cfg.nodes ?? []) {
        for (const cp of node.cpeMatch ?? []) {
          if (!String(cp.criteria ?? "").toLowerCase().includes(needle)) continue;
          ranges.push({
            startIncl: cp.versionStartIncluding,
            endExcl: cp.versionEndExcluding,
            endIncl: cp.versionEndIncluding,
          });
        }
      }
    }
    out.push({ cve: v.cveID, name: v.vulnerabilityName, since: v.dateAdded, ranges });
  }
  return out;
}

/**
 * Fait franchir a une base le cran declare dans le manifeste.
 *
 * L'API ne sait monter que vers la version immediatement suivante : on refuse
 * donc toute cible qui n'est pas celle-la, plutot que d'enchainer des montees
 * que personne n'a decidees. Un retard de plusieurs versions se rattrape en
 * autant de pull requests, ce qui est le but.
 *
 * Une montee coupe le service et ne se retourne pas : la sauvegarde la precede
 * et son echec l'annule, exactement comme pour un deploiement.
 */
/**
 * Applique les montees de base declarees. En serie et jamais de front : une
 * montee coupe le service, les mener ensemble multiplierait l'indisponibilite
 * au lieu de l'etaler.
 */
/**
 * Fait avancer d'un cran les versions de base declarees, dans le manifeste
 * seulement, pour qu'une pull request porte la decision.
 *
 * Renovate ne peut pas s'en charger : une version de base Scalingo n'est pas
 * une dependance publiee quelque part, c'est un etat de la plateforme, et
 * aucune datasource ne l'expose. Le watcher tient donc ce role lui-meme.
 *
 * Seules les bases deja pilotees sont proposees : ajouter le champ une premiere
 * fois reste une decision humaine, sans quoi le watcher s'attribuerait des
 * bases que personne ne lui a confiees.
 */
async function proposeDatabaseUpgrades(targets: AppEntry[], token: string): Promise<void> {
  if (!token && !fgp) {
    log("Aucun acces a Scalingo : aucune montee ne peut etre relevee.");
    return;
  }

  const source = readFileSync(paths.manifest, "utf8");
  const document = parseDocument(source);
  const proposals: Array<{ app: string; from: string; to: string }> = [];
  const managed = targets.filter((e) => e.database && !e.paused);
  let failures = 0;

  for (const entry of managed) {
    const key = keyOf(entry);
    const expected = entry.database!.version;
    try {
      const addons = await findDatabaseAddons(entry);
      if (addons.length !== 1) continue;
      const auth = await dbAuthFor(entry, addons[0].id);
      const { database } = await req<{
        database: { readable_version: string; next_version_id: string | null };
      }>(`${dbApiHost(entry.region)}/api/databases/${addons[0].id}`, auth.token, { headers: auth.headers });

      // On ne propose que depuis un etat conforme : si le manifeste est deja en
      // avance sur le reel, c'est une montee en attente, pas une a proposer.
      if (database.readable_version !== expected) {
        log(`  ${key} : manifeste ${expected}, base ${database.readable_version}, montee deja en attente`);
        continue;
      }
      if (!database.next_version_id) {
        log(`  ${key} : base en ${expected}, deja au dernier cran`);
        continue;
      }
      const { database_type_version: v } = await req<{
        database_type_version: { major: number; minor: number; patch: number; build: number };
      }>(`${dbApiHost(entry.region)}/api/database_type_versions/${database.next_version_id}`, auth.token, {
        headers: auth.headers,
      });
      const nextVersion = `${v.major}.${v.minor}.${v.patch}-${v.build}`;

      if (crossesMajor(expected, nextVersion) && entry.database!.major !== "allowed") {
        log(`  ${key} : ${expected} -> ${nextVersion} franchit une majeure, non proposee (database.major: hold)`);
        continue;
      }

      const path = ["apps", appIndex(document, entry), "database", "version"];
      if (path[1] === -1 || document.getIn(path) !== expected) {
        log(`  ${key} : version ${expected} introuvable dans le manifeste, rien n'est modifie`);
        continue;
      }
      document.setIn(path, nextVersion);
      proposals.push({ app: entry.app, from: expected, to: nextVersion });
      log(`  ${key} : ${expected} -> ${nextVersion}`);
    } catch (e) {
      failures++;
      log(`  ${key} : releve impossible (${(e as Error).message.slice(0, 160)})`);
    }
  }

  // Sans ce garde, un acces casse se lisait comme un parc deja a jour : le
  // passage sortait en succes et le workflow annoncait qu'il n'y avait rien a
  // proposer.
  if (managed.length > 0 && failures === managed.length) {
    throw new Error(`aucune des ${failures} base(s) pilotee(s) n'a pu etre relevee`);
  }

  if (proposals.length === 0) {
    log(`\nAucune montee de base a proposer.`);
    if (OPT.dryRun) return;
    // Un repertoire de sortie encore a creer ne contient rien de perime.
    for (const name of paths.outDir ? [PROPOSAL_FILE, PR_TITLE_FILE, PR_BODY_FILE] : []) {
      const stale = join(paths.outDir, name);
      if (existsSync(stale)) unlinkSync(stale);
    }
    return;
  }
  if (OPT.dryRun) {
    log(`\n${proposals.length} montee(s) de base a proposer (plan : manifeste et sorties laisses en l'etat).`);
    return;
  }

  let options = writeOptions(source);
  if (!options) {
    log(`\nMise en forme de ${shown(paths.manifest)} non reproductible : il est reecrit dans la forme par defaut.`);
    options = { lineWidth: 0 };
  }
  writeFileSync(paths.manifest, document.toString(options));
  log(`\n${proposals.length} montee(s) de base proposee(s) dans le manifeste.`);

  writeFileSync(
    outFile(paths, PROPOSAL_FILE),
    JSON.stringify({ apps: proposals }, null, 2) + "\n",
  );
  const pr = describeProposal(proposals);
  writeFileSync(outFile(paths, PR_TITLE_FILE), pr.title + "\n");
  writeFileSync(outFile(paths, PR_BODY_FILE), pr.body + "\n");
}

/**
 * Titre et corps de la pull request de montee de base.
 *
 * La branche etant reutilisee d'un passage a l'autre, une pull request deja
 * relue peut se retrouver a porter autre chose. Son libelle doit donc decrire
 * ce qu'elle contient maintenant, et non ce qui avait ete propose la fois
 * precedente.
 */
export function describeProposal(proposals: Array<{ app: string; from: string; to: string }>): {
  title: string;
  body: string;
} {
  const names = proposals.map((r) => r.app).join(", ");
  const targets = new Set(proposals.map((r) => r.to));
  let title =
    proposals.length === 1
      ? `Monter la base de ${proposals[0].app} en ${proposals[0].to}`
      : targets.size === 1
        ? `Monter ${proposals.length} bases en ${[...targets][0]} : ${names}`
        : `Monter ${proposals.length} bases d'un cran : ${names}`;
  if (title.length > 100) title = `Monter ${proposals.length} bases d'un cran`;

  const body = [
    "Chaque base ne peut franchir qu'un cran a la fois : l'API Scalingo ne sait",
    "monter que vers la version immediatement suivante. Un retard de plusieurs",
    "versions demande donc autant de pull requests que de crans.",
    "",
    "**Fusionner autorise la montee, sans la declencher.** La reconciliation",
    "l'appliquera a son passage suivant, precedee d'une sauvegarde dont l'echec",
    "annule l'operation.",
    "",
    "Une montee de base coupe le service le temps de l'operation et ne se retourne",
    "pas : le retour arriere passe par la restauration de la sauvegarde. A fusionner",
    "quand l'equipe qui exploite la base est disponible.",
    "",
    `### ${proposals.length} base(s) concernee(s)`,
    "",
    ...proposals.map((r) => `- \`${r.app}\` : ${r.from} vers ${r.to}`),
    "",
    "Les montees sont enchainees en serie et jamais menees de front : chacune",
    "coupe le service de son application, les mener ensemble multiplierait",
    "l'indisponibilite au lieu de l'etaler.",
    "",
    "Pour n'en faire qu'une partie, retirer les lignes correspondantes avant de",
    "fusionner : les autres reviendront au passage suivant.",
  ];
  return { title, body: body.join("\n") };
}

type AdvisoryProposal = { app: string; tool: string; from: string; to: string; advisories: string[] };

/**
 * Fait avancer dans le manifeste les versions d'outil que les avis de leur
 * amont couvrent, pour qu'une pull request porte la decision.
 *
 * Renovate ne peut pas s'en charger, pour la raison exacte qui lui interdit de
 * suivre les versions de bases : un outil installe par un buildpack depuis une
 * variable d'environnement n'est une dependance d'aucun ecosysteme de paquets.
 * Une alerte Dependabot exige un avis revu, rattache a l'un des ecosystemes
 * supportes, et une dependance visible dans le graphe de dependances ;
 * `osvVulnerabilityAlerts` ne couvre qu'une dizaine de datasources de paquets.
 * Le watcher ouvre donc lui-meme cette pull request, second et dernier endroit
 * du projet ou il en cree une.
 *
 * Elle juge la version du manifeste et non celle du lock : le manifeste est
 * l'intention, et c'est la seule chose que cette commande edite. Proposer depuis
 * ce qui tourne ferait reculer le manifeste des qu'il est en avance. Le constat
 * du rapport, lui, juge bien ce qui tourne.
 *
 * Aucun acces a Scalingo : les avis et le manifeste suffisent. Les applications
 * en pause sont ecartees, comme pour les bases, rien n'y etant jamais deploye.
 */
async function proposeSecurityUpgrades(targets: AppEntry[]): Promise<void> {
  const source = readFileSync(paths.manifest, "utf8");
  const document = parseDocument(source);
  const proposals: AdvisoryProposal[] = [];
  const verdicts = new Map<string, AdvisoryVerdict | null>();
  let withUpstream = 0;
  let failures = 0;

  for (const entry of targets.filter((e) => !e.paused)) {
    const key = keyOf(entry);
    const upstream = upstreamOf(entry.tool);
    if (!upstream) {
      log(`  ${key} : amont inconnu, aucun avis a confronter`);
      continue;
    }
    withUpstream++;
    const version = entry.tool.version;
    const couple = `${upstream.repo}#${upstream.line}#${version}`;
    if (!verdicts.has(couple)) {
      const list = await advisoriesFor(upstream.repo, ghJson);
      verdicts.set(couple, list ? judgeAdvisories(list, version, upstream.line) : null);
    }
    const verdict = verdicts.get(couple)!;

    if (!verdict) {
      failures++;
      log(`  ${key} : avis de ${upstream.repo} illisibles, ou ${version} incomparable`);
      continue;
    }
    if (verdict.hits.length === 0) {
      log(`  ${key} : ${version}, aucun avis de ${upstream.repo} ne la couvre`);
      continue;
    }
    const names = verdict.hits.map((h) => h.cve ?? h.ghsa).join(", ");
    if (!verdict.fix) {
      log(`  ${key} : ${version} affectee par ${names}, aucun correctif atteignable dans sa ligne`);
      continue;
    }

    const path = ["apps", appIndex(document, entry), "tool", "version"];
    if (path[1] === -1 || document.getIn(path) !== version) {
      log(`  ${key} : version ${version} introuvable dans le manifeste, rien n'est modifie`);
      continue;
    }
    document.setIn(path, verdict.fix);
    proposals.push({
      app: entry.app,
      tool: toolName(entry.tool.env),
      from: version,
      to: verdict.fix,
      advisories: verdict.hits.map((h) => h.cve ?? h.ghsa),
    });
    log(`  ${key} : ${version} -> ${verdict.fix} (${names})`);
  }

  // Comme pour les bases : sans ce garde, une API injoignable se lirait comme un
  // parc indemne, et le passage sortirait en succes.
  if (withUpstream > 0 && failures === withUpstream) {
    throw new Error(`aucun des ${failures} amont(s) concerne(s) n'a pu etre releve`);
  }

  if (proposals.length === 0) {
    log(`\nAucune montee de securite a proposer.`);
    if (OPT.dryRun) return;
    // Un repertoire de sortie encore a creer ne contient rien de perime.
    for (const name of paths.outDir ? [SECURITY_PROPOSAL_FILE, PR_TITLE_FILE, PR_BODY_FILE] : []) {
      const stale = join(paths.outDir, name);
      if (existsSync(stale)) unlinkSync(stale);
    }
    return;
  }
  if (OPT.dryRun) {
    log(`\n${proposals.length} montee(s) de securite a proposer (plan : manifeste et sorties laisses en l'etat).`);
    return;
  }

  let options = writeOptions(source);
  if (!options) {
    log(`\nMise en forme de ${shown(paths.manifest)} non reproductible : il est reecrit dans la forme par defaut.`);
    options = { lineWidth: 0 };
  }
  writeFileSync(paths.manifest, document.toString(options));
  log(`\n${proposals.length} montee(s) de securite proposee(s) dans le manifeste.`);

  writeFileSync(outFile(paths, SECURITY_PROPOSAL_FILE), JSON.stringify({ apps: proposals }, null, 2) + "\n");
  const pr = describeAdvisoryProposal(proposals);
  writeFileSync(outFile(paths, PR_TITLE_FILE), pr.title + "\n");
  writeFileSync(outFile(paths, PR_BODY_FILE), pr.body + "\n");
}

/**
 * Titre et corps de la pull request de montee de securite.
 *
 * Meme contrainte que pour les bases : la branche etant reutilisee d'un passage
 * a l'autre, une pull request deja relue peut se retrouver a porter autre chose,
 * et son libelle doit decrire ce qu'elle contient maintenant.
 */
export function describeAdvisoryProposal(proposals: AdvisoryProposal[]): { title: string; body: string } {
  const tools = new Set(proposals.map((p) => p.tool));
  const what = tools.size === 1 ? [...tools][0] : `${tools.size} outils`;
  const reached = new Set(proposals.map((p) => p.to));
  const names = proposals.map((p) => p.app).join(", ");
  let title =
    proposals.length === 1
      ? `Monter ${what} de ${proposals[0].app} en ${proposals[0].to}, avis de securite`
      : reached.size === 1
        ? `Monter ${what} en ${[...reached][0]} sur ${proposals.length} apps, avis de securite : ${names}`
        : `Monter ${what} sur ${proposals.length} apps, avis de securite : ${names}`;
  if (title.length > 100) title = `Monter ${what} sur ${proposals.length} app(s), avis de securite`;

  const all = [...new Set(proposals.flatMap((p) => p.advisories))];
  const body = [
    "Les versions en service de ces applications sont couvertes par un avis de",
    "securite publie par le depot amont de leur outil. La version visee est la",
    "plus basse de leur ligne qu'aucun de ces avis ne couvre.",
    "",
    "**Pourquoi ce releve ne vit pas dans Renovate.** Un outil installe par un",
    "buildpack depuis une variable d'environnement n'est une dependance d'aucun",
    "ecosysteme de paquets. Une alerte Dependabot exige un avis revu, rattache a",
    "l'un des ecosystemes supportes, et une dependance visible dans le graphe de",
    "dependances : `manifest.yaml` n'est pas un manifeste reconnu.",
    "`osvVulnerabilityAlerts` ne couvre qu'une dizaine de datasources de paquets.",
    "C'est le meme cas que les versions de bases Scalingo, qui ne sont publiees",
    "nulle part et dont le watcher ouvre lui-meme la pull request de montee.",
    "",
    "Ni le CVE ni le score CVSS ne servent de cle : la majorite des avis du depot",
    "Metabase n'en portent aucun. Seules les plages `vulnerable_version_range` et",
    "`patched_versions` de l'avis sont lues.",
    "",
    "**Fusionner autorise la montee, sans la declencher.** La reconciliation la",
    "deploiera a son passage suivant, precedee d'une sauvegarde dont l'echec",
    "annule l'operation.",
    "",
    `### ${proposals.length} application(s) concernee(s)`,
    "",
    ...proposals.map((p) => `- \`${p.app}\` : ${p.tool} ${p.from} vers ${p.to} (${p.advisories.join(", ")})`),
    "",
    `### ${all.length} avis`,
    "",
    ...all.map((a) => `- ${a}`),
    "",
    "Pour n'en faire qu'une partie, retirer les lignes correspondantes avant de",
    "fusionner : les autres reviendront au passage suivant.",
    "",
    "Une faille sans correctif atteignable dans la ligne en service n'apparait pas",
    "ici : elle figure au tableau de bord, sans pull request. Monter de ligne est",
    "une montee fonctionnelle, qui ne se decide pas sous la pression d'un avis.",
  ];
  return { title, body: body.join("\n") };
}

/** Vrai si passer de l'une a l'autre franchit une majeure du moteur. */
const crossesMajor = (current: string, target: string) =>
  current.split(".")[0] !== target.split(".")[0];

/**
 * Rang d'une app dans le document du manifeste, ou -1.
 *
 * Designee par region et par nom, comme partout ailleurs dans le moteur : le nom
 * seul ne suffit pas, et rien ne garantit son unicite. `init` ecrit une entree
 * par region et par app sans dedoublonner les noms, le schema ne contraint pas
 * l'unicite et --validate ne la verifie pas. Sur le nom seul, deux instances
 * homonymes dans deux regions rendaient le meme rang : la seconde se faisait
 * ecarter sur un message faux, "version introuvable dans le manifeste", et le
 * passage sortait en succes sans avoir propose sa montee.
 */
function appIndex(document: Document, ref: AppRef): number {
  const apps = document.get("apps");
  if (!isSeq(apps)) return -1;
  return apps.items.findIndex(
    (item) => isMap(item) && item.get("app") === ref.app && item.get("region") === ref.region,
  );
}

/**
 * Options d'ecriture qui reproduisent le manifeste a l'identique, ou null.
 *
 * La lib reecrit le document entier. Avec ses reglages par defaut, un manifeste
 * indente a quatre espaces, ou aux listes non indentees, ressortait reformate,
 * et la pull request de montee portait un diff de tout le fichier.
 */
export function writeOptions(source: string): ToStringOptions | null {
  for (const indent of [2, 4, 3]) {
    for (const indentSeq of [true, false]) {
      const options: ToStringOptions = { indent, indentSeq, lineWidth: 0 };
      if (parseDocument(source).toString(options) === source) return options;
    }
  }
  return null;
}

async function applyDatabases(targets: AppEntry[], token: string): Promise<void> {
  const managed = targets.filter((e) => e.database && !e.paused);
  if (managed.length === 0) return;

  // La validation des pull requests tourne volontairement sans acces a
  // Scalingo, pour ne pas exposer la cle du proxy a une branche quelconque.
  // Elle doit donc pouvoir annoncer les cibles sans les verifier.
  if (!token && !fgp) {
    log(`\nBases pilotees : ${managed.length}, non relevees faute d'acces`);
    for (const entry of managed) log(`  ${keyOf(entry)} : cible ${entry.database!.version}`);
    return;
  }

  log(`\nBases pilotees : ${managed.length}`);
  for (const entry of managed) {
    const key = keyOf(entry);
    const expected = entry.database!.version;
    try {
      const addons = await findDatabaseAddons(entry);
      if (addons.length === 0) {
        log(`  ${key} : aucune base trouvee alors que le manifeste en declare une`);
        note(key, `le manifeste declare une version de base mais aucun addon de base n'existe`);
        continue;
      }
      if (addons.length > 1) {
        log(`  ${key} : ${addons.length} bases, le manifeste n'en designe qu'une, rien n'est tente`);
        note(key, `${addons.length} bases sur cette app : le manifeste ne sait pas laquelle piloter`);
        continue;
      }
      if (OPT.dryRun) {
        log(`  ${key} : cible ${expected} (plan, aucune montee)`);
        continue;
      }
      const result = await upgradeDatabase(entry, addons[0].id, expected, log);
      if (result === "up-to-date") log(`  ${key} : base deja en ${expected}`);
    } catch (e) {
      log(`  ${key} : INTERROMPU : ${(e as Error).message}`);
      note(key, `montee de base interrompue : ${(e as Error).message.slice(0, 200)}`);
    }
  }
}

async function upgradeDatabase(
  entry: AppEntry,
  addonId: string,
  expected: string,
  emit: (l: string) => void,
): Promise<"upgraded" | "up-to-date" | "rejected" | "error"> {
  const key = keyOf(entry);
  const auth = await dbAuthFor(entry, addonId);
  const base = `${dbApiHost(entry.region)}/api/databases/${addonId}`;

  const { database } = await req<{
    database: { readable_version: string; next_version_id: string | null };
  }>(base, auth.token, { headers: auth.headers });

  if (database.readable_version === expected) return "up-to-date";

  if (!database.next_version_id) {
    emit(`    la base est en ${database.readable_version}, aucune montee n'est proposee`);
    note(key, `base en ${database.readable_version}, le manifeste attend ${expected} mais aucune montee n'est proposee`);
    return "rejected";
  }

  const { database_type_version: nextVersion } = await req<{
    database_type_version: { major: number; minor: number; patch: number; build: number };
  }>(`${dbApiHost(entry.region)}/api/database_type_versions/${database.next_version_id}`, auth.token, {
    headers: auth.headers,
  });
  const nextName = `${nextVersion.major}.${nextVersion.minor}.${nextVersion.patch}-${nextVersion.build}`;

  if (nextName !== expected) {
    emit(`    la base est en ${database.readable_version}, la suivante est ${nextName}, le manifeste attend ${expected}`);
    note(key, `cible de base inatteignable : depuis ${database.readable_version}, seule ${nextName} est accessible, le manifeste attend ${expected}`);
    return "rejected";
  }

  if (crossesMajor(database.readable_version, expected) && entry.database!.major !== "allowed") {
    emit(`    ${database.readable_version} -> ${expected} franchit une majeure du moteur, refuse`);
    emit(`    poser database.major: allowed dans le manifeste pour l'autoriser`);
    note(key, `montee de ${database.readable_version} vers ${expected} refusee : elle franchit une majeure du moteur et database.major vaut hold`);
    return "rejected";
  }

  emit(`    sauvegarde avant montee de base...`);
  const backup = await backupAddon(entry, addonId, emit);
  emit(`    sauvegarde ${backup.id} disponible`);

  emit(`    montee de la base ${database.readable_version} -> ${nextName}...`);
  // L'URL de suivi est celle que Scalingo renvoie en en-tete Location, et non
  // une URL reconstruite : la reconstruire a produit un 404 alors que la montee
  // s'etait bien lancee, et le suivi rapportait un echec sur une operation
  // reussie. Seul le chemin est conserve, l'hote devant rester le proxy.
  const launched = await fetch(`${base}/upgrade`, {
    method: "POST",
    headers: {
      ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
      Accept: "application/json",
      ...auth.headers,
    },
  });
  if (!launched.ok) {
    const body = await launched.text().catch(() => "");
    if (deniedByProxy(launched, body)) throw new Error(`refus du proxy sur POST ${base}/upgrade : ${REGENERATE_HINT}`);
    throw new Error(`${launched.status} sur POST ${base}/upgrade${body ? ` :: ${body.slice(0, 200)}` : ""}`);
  }
  const location = launched.headers.get("location");
  const payload = (await launched.json().catch(() => ({}))) as {
    operation_id?: string;
    operation?: { id: string };
  };
  const operationId = payload.operation_id ?? payload.operation?.id;
  const trackingUrl = location
    ? `${dbApiHost(entry.region)}${new URL(location, dbApiHost(entry.region)).pathname}`
    : operationId
      ? `${dbApiHost(entry.region)}/api/operations/${operationId}`
      : null;

  if (!trackingUrl) {
    emit(`    montee lancee, aucune adresse de suivi rendue, etat non verifiable`);
    note(key, `montee de base lancee sans adresse de suivi : verifier son aboutissement a la main`);
    return "error";
  }

  // La base fait foi, pas l'operation : un suivi devenu introuvable ne dit rien
  // de l'aboutissement, alors que la version en place le dit exactement.
  const reachedTarget = async (): Promise<boolean> => {
    try {
      const { database: d } = await req<{ database: { readable_version: string } }>(base, auth.token, {
        headers: auth.headers,
      });
      return d.readable_version === expected;
    } catch {
      return false;
    }
  };

  const deadline = Date.now() + DB_UPGRADE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    let operation: { status: string; error?: string };
    try {
      ({ operation } = await req<{ operation: { status: string; error?: string } }>(trackingUrl, auth.token, {
        headers: auth.headers,
      }));
    } catch (e) {
      if (await reachedTarget()) {
        emit(`    succes (suivi indisponible, la base est en ${expected})`);
        return "upgraded";
      }
      throw e;
    }
    if (operation.status === "done") {
      emit(`    succes`);
      return "upgraded";
    }
    if (operation.status === "pending" || operation.status === "running") continue;
    if (/error|fail/i.test(operation.status)) {
      emit(`    ECHEC de la montee (${operation.status})`);
      note(key, `montee de base en echec (${operation.status}${operation.error ? ` : ${operation.error.slice(0, 160)}` : ""}). La sauvegarde ${backup.id} precede la tentative.`);
      return "error";
    }
  }
  emit(`    montee toujours en cours au bout de ${Math.round(DB_UPGRADE_TIMEOUT_MS / 60000)} minutes, abandon du suivi`);
  note(key, `montee de base toujours en cours apres ${Math.round(DB_UPGRADE_TIMEOUT_MS / 60000)} minutes : elle se poursuit cote Scalingo, verifier son aboutissement`);
  return "error";
}

/** Nom de la version que Scalingo propose ensuite, ou null s'il n'en propose pas. */
async function nextVersionName(
  entry: AppEntry,
  addonId: string,
): Promise<string | null> {
  try {
    const auth = await dbAuthFor(entry, addonId);
    const { database } = await req<{ database: { next_version_id: string | null } }>(
      `${dbApiHost(entry.region)}/api/databases/${addonId}`,
      auth.token,
      { headers: auth.headers },
    );
    if (!database.next_version_id) return null;
    const { database_type_version: v } = await req<{
      database_type_version: { major: number; minor: number; patch: number; build: number };
    }>(`${dbApiHost(entry.region)}/api/database_type_versions/${database.next_version_id}`, auth.token, {
      headers: auth.headers,
    });
    return `${v.major}.${v.minor}.${v.patch}-${v.build}`;
  } catch {
    return null;
  }
}

async function checkDatabases(targets: AppEntry[], token: string): Promise<void> {
  if (!token && !fgp) return;
  let readCount = 0;
  for (const entry of targets) {
    let addons: Array<{ id: string; addon_provider: { id: string; name: string } }>;
    try {
      addons = await findDatabaseAddons(entry);
    } catch {
      continue;
    }
    for (const addon of addons) {
      const db = await readDatabaseVersion(entry, addon.id);
      if (!db) continue;
      readCount++;
      const nextVersion = db.upgradable ? await nextVersionName(entry, addon.id) : null;
      observedDatabases.set(keyOf(entry), { version: db.version, nextVersion, engine: addon.addon_provider?.id ?? null });
      if (!db.upgradable) continue;

      // Une montee qu'on a decide de retenir n'est pas une echeance : la
      // signaler a chaque passage rendrait l'alerte permanente, donc ignoree.
      // Une app en pause est dans ce cas, puisque rien n'y sera monte.
      if (entry.paused) continue;
      if (nextVersion && crossesMajor(db.version, nextVersion) && entry.database?.major !== "allowed") {
        continue;
      }
      warn(
        keyOf(entry),
        `base en ${db.version}, ${nextVersion ?? "une version plus recente"} est disponible`,
      );
    }
  }
  if (readCount > 0) dbChecked = readCount;
}

let dbChecked = 0;

async function checkExploited(targets: AppEntry[], lock: Lock): Promise<void> {
  // Une version par produit suffit a interroger les sources : les instances
  // partagent la meme, et le reste n'est qu'une comparaison locale.
  const products = new Map<string, string>();
  for (const e of targets) products.set(envToProduct(e.tool.env), e.tool.env);

  for (const [product] of products) {
    const exploits = await exploitedRangesFor(product);
    if (exploits.length === 0) continue;
    for (const e of targets) {
      if (envToProduct(e.tool.env) !== product) continue;
      const raw = lock.apps[keyOf(e)]?.tool.version ?? e.tool.version;
      const v = raw ? pinnedVersion(raw) : null;
      if (!v) continue;
      for (const f of exploits) {
        if (!f.ranges.some((r) => versionInRange(v, r))) continue;
        alert(
          keyOf(e),
          `${raw} est affectee par ${f.cve} (${f.name}), exploitee depuis le ${f.since}`,
        );
      }
    }
  }
}

const envToProduct = (envName: string) => envName.replace(/_VERSION$/, "").toLowerCase();

// Nombre d'avis lus par depot amont, et depots dont la liste n'a pas pu l'etre.
// Une surveillance muette doit dire qu'elle a regarde : sans ce decompte, un
// amont sans avis sur les versions en service et un releve en panne rendent
// exactement le meme rapport.
const advisoriesRead = new Map<string, number>();
const advisoriesUnread = new Set<string>();

/**
 * Confronte les versions en service aux avis de securite de leur depot amont.
 *
 * Renovate ne peut pas tenir ce role, pour la raison exacte qui lui interdit de
 * suivre les versions de bases Scalingo : un outil qu'un buildpack installe
 * depuis une variable d'environnement n'est une dependance d'aucun ecosysteme de
 * paquets. Son `vulnerabilityAlerts` ne s'applique qu'a ce que la plateforme
 * sait rattacher a une dependance, et `osvVulnerabilityAlerts` qu'a une dizaine
 * de datasources de paquets. Le watcher releve donc lui-meme, comme il propose
 * lui-meme les montees de bases.
 *
 * Un appel par couple depot amont et version en service : sept instances du
 * meme outil a la meme version donneraient sept fois la meme requete. Le verdict
 * se rend en revanche par application, le parc n'etant pas homogene : six
 * instances en v0.64.4.2 et une en v0.63.16 sont deux situations distinctes.
 *
 * Seule une faille dont le correctif est atteignable est signalee. Une faille
 * sans correctif atteignable reste au tableau, sans passer dans ce qui demande
 * une intervention : la signaler a chaque passage en ferait l'alerte permanente
 * qu'on apprend a ignorer, comme la montee de base volontairement retenue. Et
 * rien ne serait propose : il n'existe pas toujours de version corrigee le jour
 * ou on apprend la faille.
 */
async function checkAdvisories(targets: AppEntry[], lock: Lock): Promise<void> {
  const judged = new Map<string, { verdict: AdvisoryVerdict | null; missing: string | null }>();
  for (const entry of targets) {
    const key = keyOf(entry);
    const upstream = upstreamOf(entry.tool);
    if (!upstream) continue;
    const version = lock.apps[key]?.tool.version ?? entry.tool.version;
    if (!version) continue;

    const couple = `${upstream.repo}#${upstream.line}#${version}`;
    let seen = judged.get(couple);
    if (!seen) {
      const list = await advisoriesFor(upstream.repo, ghJson);
      if (!list) advisoriesUnread.add(upstream.repo);
      else advisoriesRead.set(upstream.repo, list.length);
      const verdict = list ? judgeAdvisories(list, version, upstream.line) : null;
      seen = { verdict, missing: verdict ? null : list ? "version illisible" : "avis illisibles" };
      judged.set(couple, seen);
    }
    // Le verdict se partage par couple, l'enregistrement est par application :
    // la pause est une decision prise app par app.
    observedAdvisories.set(key, { version, repo: upstream.repo, ...seen, paused: Boolean(entry.paused) });
  }
}

/**
 * Confronte la ligne de version en service a la fin de vie que son editeur
 * annonce.
 *
 * Rien dans l'outil ne disait ce moment. La borne `allowedVersions` du preset
 * Renovate tient la ligne suivie a la main, son commentaire dit "a editer au
 * prochain changement de LTS", et personne n'etait prevenu de ce changement : il
 * a fallu une recherche manuelle pour etablir que la 0.65, plus recente et donc
 * tentante, sortait du support long et mourait onze mois avant la 0.64 en
 * service.
 *
 * La veille ne deploie rien, ne propose rien et n'edite pas cette borne : la
 * ligne suivie reste une decision humaine, portee par le preset. Elle signale,
 * et c'est tout.
 *
 * Un appel reseau par outil, le cache de lifecycleFor s'en chargeant, et un
 * verdict par couple outil, ligne et version : un parc heterogene juge chaque
 * version qu'il porte sans relire la source. Un outil dont le nom chez la source
 * de fin de vie est inconnu est ecarte avant tout appel : la veille se tait sur lui, elle ne devine
 * pas son nom chez la source.
 */
async function checkLifecycle(targets: AppEntry[], lock: Lock): Promise<void> {
  const judged = new Map<string, { verdict: LifecycleVerdict | null; missing: string | null }>();
  const today = Date.now();
  for (const entry of targets) {
    const key = keyOf(entry);
    const upstream = upstreamOf(entry.tool);
    if (!upstream?.lifecycle) continue;
    const version = lock.apps[key]?.tool.version ?? entry.tool.version;
    if (!version) continue;

    const product = upstream.lifecycle;
    const couple = `${product}#${upstream.line}#${version}`;
    let seen = judged.get(couple);
    if (!seen) {
      const lines = await lifecycleFor(product, fetchJson);
      if (!lines) {
        // Un releve en panne n'est pas un parc sain. Sans cette echeance,
        // warnings redevient vide, le rapport repasse en etat sain et l'action
        // qui notifie annonce un retour a la normale sur un parc dont la ligne
        // peut avoir cesse de recevoir des correctifs. Un 503 chez la source
        // suffirait a envoyer cette fausse bonne nouvelle. Meme raison, et meme
        // forme, qu'une liste de stacks illisible.
        if (!lifecycleUnread.has(product)) {
          warn(product, `fin de vie de ${product} illisible, aucune echeance de ligne n'a pu etre verifiee`);
        }
        lifecycleUnread.add(product);
      } else {
        lifecycleRead.set(product, lines.length);
      }
      const verdict = lines ? judgeLifecycle(lines, version, upstream.line, today) : null;
      seen = {
        verdict,
        missing: verdict
          ? null
          : !lines
            ? "fin de vie illisible"
            : pinnedVersion(version)
              ? `aucune ligne de ${product} ne la porte`
              : "version illisible",
      };
      judged.set(couple, seen);
    }
    observedLifecycle.set(key, { version, product, ...seen });
    // La fin de support est une date qui tombe, comme la depreciation d'un
    // stack : elle part dans les echeances, donc au journal, dans l'issue d'etat
    // et dans la notification. La ligne de support long plus recente n'est pas
    // une date mais une decision a instruire, et resterait des mois dans l'issue
    // a chaque passage : elle reste au journal, plus bas.
    if (seen.verdict && lifecycleDue(seen.verdict)) warn(key, lifecycleDeadline(seen.verdict, version));
  }
}

// ---------------------------------------------------------------- runtimes

/** Un runtime, ou l'image de la pile, tel que le passage le juge. */
type RuntimeRow = {
  component: string;
  installed: string | null;
  /** Ce qu'un rebuild installerait, ou la raison de ne pas le savoir. */
  next: string | null;
  state: "à jour" | "rebuild utile" | "sans verdict" | "relevé";
};

const observedRuntimes = new Map<string, RuntimeRow[]>();

/**
 * Au-dela, Scalingo n'a pas repris une version qu'Heroku publie depuis une
 * semaine. Le retard ordinaire va de quelques heures a deux semaines, et le
 * seuil en leve une partie, au prix d'une echeance de plus, pour attraper le cas
 * de 2025 : la ligne 17 a saute toute une mise a jour de securite pendant 108
 * jours.
 */
export const SCALINGO_LAG_DAYS = 7;

const textCache = new Map<string, Promise<Fetched>>();

/**
 * Texte brut d'une adresse, ou null quand elle n'a pas repondu. Memorise par
 * adresse, echec compris : les apps d'un parc partagent le meme inventaire et
 * souvent le meme commit, et relire la meme panne ne dirait rien de plus.
 */
function fetchText(url: string): Promise<Fetched> {
  let pending = textCache.get(url);
  if (!pending) {
    pending = fetch(url)
      .then(async (res) => ({ status: res.status, body: res.ok ? await res.text() : "" }))
      .catch(() => null);
    textCache.set(url, pending);
  }
  return pending;
}

/** Image de pile telle qu'affichee : `scalingo-22:v21`. */
const shortImage = (image: string) => image.replace(/^scalingo\//, "");

/**
 * Pile de l'app et son image courante. La pile vient de l'etat de l'app quand
 * le passage l'a lu, a defaut de l'image du dernier build, qui en porte le nom.
 */
async function stackOfApp(entry: AppEntry, built: string | null): Promise<{ name: string; baseImage: string | null } | null> {
  const id = appStacks.get(keyOf(entry));
  if (id) {
    const stack = (await readStacks(entry.region)).get(id);
    if (stack) return { name: stack.name, baseImage: stack.baseImage };
  }
  const named = built ? /scalingo-\d+(?:-minimal)?/.exec(built) : null;
  return named ? { name: named[0], baseImage: null } : null;
}

/**
 * Confronte ce que le dernier build reussi a installe a ce qu'un rebuild
 * installerait.
 *
 * Le verdict ne declenche rien : la regle d'age refait les builds, qu'il y ait
 * prevision ou non. Il dit ce qui tourne, et ce qu'un rebuild changerait, pour
 * qu'on puisse l'avancer par --rebuild sans attendre.
 *
 * Seul le retard de Scalingo sur Heroku devient une echeance : aucun rebuild ne
 * le resout, et il n'a pas de fin connue.
 */
async function checkRuntimes(targets: AppEntry[], lock: Lock): Promise<void> {
  try {
    await judgeRuntimes(targets, lock);
  } catch (e) {
    // Une prevision qui leve ne doit pas emporter l'ecriture du rapport, que le
    // passage a de toute facon a rendre : le releve du KEV l'a fait une fois,
    // apres une vague deja deployee.
    warn(JVM_COMMON, `veille des runtimes interrompue, aucune prevision n'est sure : ${(e as Error).message.slice(0, 200)}`);
  }
}

const isRepo = (a: string | null | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();

async function judgeRuntimes(targets: AppEntry[], lock: Lock): Promise<void> {
  const unread = new Set<string>();
  // Alias que les apps suivent sur l'inventaire principal du buildpack, sans
  // l'epingler, avec la version que Scalingo y associe : ce sont ceux dont un
  // retard sur Heroku prive le parc. L'inventaire de scalingo-20 est fige par
  // choix et n'est pas un retard.
  const followed = new Map<string, string>();
  for (const entry of targets) {
    const key = keyOf(entry);
    const known = lock.apps[key];
    const build = known?.build;
    if (!known || !build) continue;
    const stack = await stackOfApp(entry, build.stack);
    const rows: RuntimeRow[] = [];
    const used = known.buildpacks.find((b) => isRepo(b.repo, JVM_COMMON));

    // Un journal illisible ou une ligne de JDK introuvable ne valent pas un
    // parc sans JDK : sans ligne ni echeance, le JDK disparaitrait du tableau et
    // le passage se dirait complet. Une ligne introuvable dit aussi que le
    // buildpack a change de format, ce qui est deja arrive le 2025-02-26.
    if (build.runtimes === null) {
      rows.push({ component: "runtimes", installed: null, next: "journal du build illisible", state: "sans verdict" });
      unread.add("journal du build illisible");
    } else if (used && !build.runtimes.some((r) => r.component === "jdk")) {
      rows.push({ component: "JDK", installed: null, next: "ligne du JDK absente du journal", state: "sans verdict" });
      unread.add("ligne du JDK absente du journal de build");
    }

    for (const r of build.runtimes ?? []) {
      if (r.component !== "jdk") {
        rows.push({ component: r.name, installed: r.version, next: null, state: "relevé" });
        continue;
      }
      const row: RuntimeRow = { component: r.name, installed: r.version, next: null, state: "sans verdict" };
      rows.push(row);
      if (r.exact === false) row.next = "version installée non écrite au journal";
      else if (!isRepo(r.buildpack, JVM_COMMON)) row.next = "buildpack non suivi";
      else if (r.refHidden) row.next = "référence du buildpack non écrite au journal";
      else if (!isRepoRef(known.source.repo) || !isShaRef(known.source.sha)) row.next = "commit déployé illisible";
      else if (used?.ref && !isBranchRef(used.ref)) row.next = "référence du buildpack illisible";
      else if (!stack) row.next = "pile inconnue";
      else {
        const forecast: JdkForecast = await forecastJdk(
          { ref: used?.ref ?? null, stack: stack.name, source: known.source },
          fetchText,
        );
        if ("none" in forecast) {
          row.next = forecast.none;
          if (forecast.failed) unread.add(forecast.none);
        } else {
          row.next = forecast.version;
          row.state = cmpJdk(forecast.version, r.version) > 0 ? "rebuild utile" : "à jour";
          if (forecast.alias && !used?.ref && inventoryTarget(stack.name).file === "inventory.json") {
            followed.set(forecast.alias, forecast.version);
          }
        }
      }
    }

    const image: RuntimeRow = { component: "pile", installed: build.stack, next: null, state: "sans verdict" };
    if (!build.stack) image.next = "image du build non relevée";
    else if (!stack?.baseImage) image.next = "image courante non relevée";
    else {
      image.next = stack.baseImage;
      image.state = stack.baseImage === build.stack ? "à jour" : "rebuild utile";
    }
    rows.push(image);
    observedRuntimes.set(key, rows);
  }

  for (const [alias, version] of followed) {
    const seen = await upstreamLag(alias, version, fetchText, ghJson);
    if ("unreadable" in seen) {
      unread.add(seen.unreadable);
      continue;
    }
    const lag = seen.lag;
    if (!lag) continue;
    const behind = `JDK ${alias} : Heroku publie ${lag.upstream}, Scalingo en est a ${lag.scalingo}`;
    const remedy = `Aucun rebuild ne l'installera tant que Scalingo ne l'a pas repris : le signaler au support Scalingo.`;
    // Un retard etabli dont la date manque reste un retard : le taire parce que
    // l'historique ne repond pas ferait repasser le rapport en etat sain.
    if (!lag.since) {
      warn(JVM_COMMON, `${behind}, depuis une date inconnue, l'historique de l'inventaire d'Heroku etant illisible. ${remedy}`);
      continue;
    }
    const days = Math.floor((Date.now() - Date.parse(lag.since)) / 86_400_000);
    const since = `${lag.atLeast ? "au moins " : ""}le ${lag.since.slice(0, 10)}`;
    if (days < SCALINGO_LAG_DAYS) {
      log(`\n${behind}, depuis ${since}, sous le seuil de ${SCALINGO_LAG_DAYS} jours.`);
      continue;
    }
    warn(JVM_COMMON, `${behind}, publie par Heroku ${since}, il y a ${days} jours. ${remedy}`);
  }

  // Une source muette n'est pas un parc a jour : sans echeance, le rapport
  // repasserait en etat sain sur une prevision qu'on n'a pas pu faire. Meme
  // raison, et meme forme, qu'une liste de stacks ou une fin de vie illisibles.
  for (const reason of unread) warn(JVM_COMMON, `${reason}, la prevision du JDK d'un rebuild n'a pas pu etre faite`);

  const paused = new Set(targets.filter((e) => e.paused).map(keyOf));
  const useful = [...observedRuntimes].filter(
    ([key, rows]) => !paused.has(key) && rows.some((r) => r.state === "rebuild utile"),
  );
  if (useful.length > 0) {
    log(`\n${useful.length} app(s) qu'un rebuild mettrait a jour :`);
    for (const [key, rows] of useful) {
      const moves = rows.filter((r) => r.state === "rebuild utile").map((r) => `${r.component} ${r.installed} -> ${r.next}`);
      log(`  ${key} : ${moves.join(", ")}`);
    }
    log(
      `La reconciliation refait a l'identique tout build de plus de ${REBUILD_AFTER_DAYS} jours, entre ` +
        `${REBUILD_HOURS_UTC.from} h et ${REBUILD_HOURS_UTC.to} h UTC. --rebuild --app le fait sans attendre.`,
    );
  } else if (observedRuntimes.size > 0) {
    // Une surveillance muette dit qu'elle a regarde, et sur quoi elle n'a pas pu
    // conclure : sans ce decompte, un parc a jour et un releve sans verdict
    // rendraient le meme silence.
    const all = [...observedRuntimes.values()].flat();
    const judged = all.filter((r) => r.state === "à jour").length;
    const blind = all.filter((r) => r.state === "sans verdict").length;
    log(
      `\nAucun rebuild utile : ${judged} composant(s) sur ${all.length} confronte(s) a ce qu'un rebuild installerait` +
        `${blind > 0 ? `, ${blind} sans verdict` : ""}.`,
    );
  }
}

/** L'echeance que porte une ligne en fin de support, en une ligne. */
function lifecycleDeadline(v: LifecycleVerdict, version: string): string {
  const where = `${version} est sur la ${v.lts ? "ligne de support long" : "ligne"} ${v.cycle}`;
  const when = v.ended
    ? v.eol
      ? `en fin de support depuis le ${v.eol}`
      : v.unreadableEol
        ? `en fin de support, date annoncee "${v.unreadableEol}" illisible`
        : `en fin de support, sans date annoncee`
    : v.days !== null && v.days > 0
      ? `fin de support dans ${v.days} jour(s), le ${v.eol}`
      : `fin de support atteinte le ${v.eol}`;
  const next = v.nextLts ? `, ${v.nextLts.cycle} est le support long en cours` : "";
  return `${where}, ${when}${next}`;
}

/** Ce que le journal dit d'une ligne sur laquelle il reste quelque chose a dire. */
const lifecycleLine = (l: AppLifecycle): string => {
  if (!l.verdict) return `${l.version} : ${l.missing}, aucun verdict`;
  const { cycle, lts, eol, unreadableEol, nextLts } = l.verdict;
  // La fin de la ligne en service est dite avec celle qu'on propose : sans elle,
  // le lecteur ne peut pas voir ce que la montee lui gagne, ni qu'elle ne lui
  // gagne rien.
  //
  // Une fin que la source ne date pas ne peut etre ni proche ni lointaine : la
  // taire laisserait le decompte muet plus bas affirmer qu'aucune ligne
  // n'approche de sa fin, ce qui est un "supporte" sans appui.
  const where = `${l.version} est sur la ${lts ? "ligne de support long" : "ligne"} ${cycle}`;
  const until =
    eol !== null
      ? `, supportee jusqu'au ${eol}`
      : unreadableEol !== null
        ? `, fin de support annoncee "${unreadableEol}", date illisible`
        : `, dont ${l.product} ne date aucune fin de support`;
  const after = nextLts?.eol ? ` jusqu'au ${nextLts.eol}` : "";
  const next = nextLts ? `, ${nextLts.cycle} est de support long${after}` : "";
  return `${where}${until}${next}`;
};

/** Ce que le journal et le rapport disent d'un verdict, en une ligne. */
const advisoryLine = (a: AppAdvisories): string => {
  if (!a.verdict) return `${a.version} : ${a.missing}, aucun verdict`;
  const { hits, fix, unreadable } = a.verdict;
  const names = hits.map((h) => h.cve ?? h.ghsa).join(", ");
  const blind = unreadable.length > 0 ? `, ${unreadable.length} plage(s) illisible(s)` : "";
  if (hits.length === 0) return `${a.version} : aucun avis${blind}`;
  const reach = fix
    ? a.paused
      ? `corrigee en ${fix}, non proposee car en pause`
      : `corrigee en ${fix}`
    : `aucun correctif atteignable dans sa ligne`;
  return `${a.version} est affectee par ${hits.length} avis (${names}), ${reach}${blind}`;
};

// ---------------------------------------------------------------- main

// Le schema appartient au moteur : il voyage avec lui, pas avec le parc.
const SCHEMA_FILE = join(import.meta.dirname, "..", "schema", "manifest.schema.json");
const RENOVATE_BASE_FILE = join(import.meta.dirname, "..", "renovate", "base.json");

/**
 * Champs du manifeste renommes depuis leur introduction. L'ancien nom reste
 * accepte, avec un avertissement : une montee de l'outil ne doit casser aucun
 * parc, le renommage se faisant ensuite a son rythme. Un chemin qui commence
 * par apps[]. vaut pour chaque app.
 */
export type Rename = { from: string; to: string };
export const RENAMED_FIELDS: readonly Rename[] = [];

/**
 * Champs cherches sous leur nom dans le texte brut du manifeste : par les
 * expressions des presets Renovate, par les controles d'annotations de
 * --validate et par l'edition de --propose-db. Un alias n'y serait pas vu, donc
 * ni eux ni leurs parents ne passent par RENAMED_FIELDS. Les renommer demande de
 * faire evoluer ces lecteurs avec.
 */
export const RAW_FIELDS: readonly string[] = [
  "apps",
  "apps[].app",
  "apps[].paused",
  "apps[].source.branch",
  "apps[].source.sha",
  "apps[].tool.version",
  "apps[].database.version",
  "defaults.policy.minor",
  "defaults.policy.major",
];

const PER_APP = "apps[].";
type Fields = Record<string, unknown>;
const isFields = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);

function parentOf(holder: Fields, keys: string[], create: boolean): Fields | null {
  let node: Fields = holder;
  for (const key of keys.slice(0, -1)) {
    if (create && node[key] === undefined) node[key] = {};
    const next = node[key];
    if (!isFields(next)) return null;
    node = next;
  }
  return node;
}

/** Ramene chaque ancien nom a son nom courant, en place. */
export function resolveAliases(
  manifest: unknown,
  renames: readonly Rename[] = RENAMED_FIELDS,
): { warnings: string[]; errors: string[] } {
  const warnings: string[] = [];
  const errors: string[] = [];
  if (!isFields(manifest)) return { warnings, errors };
  for (const { from, to } of renames) {
    const perApp = from.startsWith(PER_APP);
    if (perApp !== to.startsWith(PER_APP)) throw new Error(`renommage ${from} -> ${to} : portees differentes`);
    const raw = RAW_FIELDS.find((field) => [from, to].some((path) => field === path || field.startsWith(`${path}.`)));
    if (raw) throw new Error(`renommage ${from} -> ${to} : ${raw} est lu dans le texte du manifeste, ou un alias ne serait pas vu`);
    const fromKeys = (perApp ? from.slice(PER_APP.length) : from).split(".");
    const toKeys = (perApp ? to.slice(PER_APP.length) : to).split(".");
    const [oldName, newName] = [fromKeys.join("."), toKeys.join(".")];
    const holders: Array<[string, Fields]> = perApp
      ? (Array.isArray(manifest.apps) ? manifest.apps : []).flatMap((app, i) =>
          isFields(app) ? [[`apps[${i}]${typeof app.app === "string" ? ` (${app.app})` : ""} : `, app] as [string, Fields]] : [],
        )
      : [["", manifest]];

    for (const [where, holder] of holders) {
      const oldParent = parentOf(holder, fromKeys, false);
      const oldKey = fromKeys.at(-1)!;
      if (!oldParent || !(oldKey in oldParent)) continue;
      const value = oldParent[oldKey];
      const newParent = parentOf(holder, toKeys, false);
      const current = newParent?.[toKeys.at(-1)!];
      // Garder l'un des deux en silence deploierait peut-etre l'autre valeur
      // que celle qu'on croit avoir ecrite.
      if (current !== undefined && !isDeepStrictEqual(current, value)) {
        errors.push(`${where}${oldName} et ${newName} se contredisent : retirer ${oldName}, ancien nom de ${newName}`);
        continue;
      }
      const target = parentOf(holder, toKeys, true);
      if (!target) {
        errors.push(`${where}${oldName} ne peut pas devenir ${newName}, dont un parent n'est pas un objet`);
        continue;
      }
      delete oldParent[oldKey];
      target[toKeys.at(-1)!] = value;
      warnings.push(`${where}${oldName} est l'ancien nom de ${newName} : toujours accepte, a renommer`);
    }
  }
  return { warnings, errors };
}

/** Ecarts d'un manifeste deja lu au schema du moteur, vide s'il est conforme. */
export function schemaErrors(manifest: unknown): string[] {
  const schema = JSON.parse(readFileSync(SCHEMA_FILE, "utf8"));
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  if (validate(manifest)) return [];
  return (validate.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`);
}

/** Manifeste lu, ses anciens noms ramenes aux noms courants, puis confronte au schema. */
export function readManifest(
  file: string,
  renames: readonly Rename[] = RENAMED_FIELDS,
): { manifest: Manifest; warnings: string[]; errors: string[] } {
  const manifest = parse(readFileSync(file, "utf8")) as Manifest;
  const { warnings, errors } = resolveAliases(manifest, renames);
  if (errors.length === 0) errors.push(...schemaErrors(manifest));
  return { manifest, warnings, errors };
}

function loadManifest(): Manifest {
  const { manifest, warnings, errors } = readManifest(paths.manifest);
  for (const w of warnings) log(`avertissement : ${w}`);
  if (errors.length > 0) {
    log(`${shown(paths.manifest)} invalide :`);
    for (const e of errors) log(`  ${e}`);
    process.exit(1);
  }
  if (warnings.length > 0) log("");
  return manifest;
}

/** Ligne qui precede celle ou commence la cle `field` d'une map YAML, ou null. */
function lineBeforeKey(source: string, map: unknown, field: string): string | null {
  if (!isMap(map)) return null;
  const pair = map.items.find((p) => isScalar(p.key) && p.key.value === field);
  const offset = isScalar(pair?.key) ? pair.key.range?.[0] : undefined;
  if (offset === undefined) return null;
  const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
  if (lineStart === 0) return null;
  return source.slice(source.lastIndexOf("\n", lineStart - 2) + 1, lineStart - 1).trim();
}

/**
 * Controles sur les donnees du parc que le schema ne peut pas exprimer, faute
 * de voir les commentaires et le lock.
 *
 * Une annotation # renovate: deplacee ou supprimee coupe la veille de la ligne
 * qui suit, sans aucune erreur visible. Une annotation git-refs qui designe un
 * autre depot que source.repo fait chercher a Renovate une branche qui n'existe
 * pas. Une entree de lock sans app n'est plus suivie et decrit un parc qui
 * n'existe pas. Une politique que Renovate ne relit pas, ecrite par exemple en
 * style flow, laisse l'automerge a son defaut sans le dire. Une pause que
 * Renovate ne relit pas, ecrite `True` ou par un alias, lui laisse proposer des
 * montees qui reecriraient le manifeste sans rien deployer.
 */
export function checkFleetData(source: string, manifest: Manifest, lock: Lock): string[] {
  const issues: string[] = [];
  const document = parseDocument(source);
  manifest.apps.forEach((entry, i) => {
    const key = keyOf(entry);
    const shaNote = lineBeforeKey(source, document.getIn(["apps", i, "source"], true), "sha") ?? "";
    const annotated = /^#\s*renovate:\s*datasource=git-refs\s+depName=(\S+)/.exec(shaNote)?.[1];
    if (!annotated) {
      issues.push(`${key} : sha n'est pas precede de son annotation # renovate: datasource=git-refs depName=${entry.source.repo}, Renovate ne le suit pas`);
    } else if (annotated !== entry.source.repo) {
      issues.push(`${key} : l'annotation de sha designe ${annotated}, le depot declare est ${entry.source.repo}`);
    }
    const versionNote = lineBeforeKey(source, document.getIn(["apps", i, "tool"], true), "version") ?? "";
    if (!/^#\s*renovate:\s*datasource=\S+\s+depName=\S+/.test(versionNote)) {
      issues.push(`${key} : tool.version n'est pas precedee de son annotation # renovate:, Renovate ne la suit pas`);
    }
  });
  const watched = appsReadByRenovate(source);
  for (const [kind, label] of [["source", "sha"], ["tool", "tool.version"]] as const) {
    const pending = [...watched[kind]];
    for (const entry of manifest.apps) {
      const found = pending.findIndex((w) => w.app === entry.app);
      if (found === -1) {
        if (issues.some((issue) => issue.startsWith(`${keyOf(entry)} : ${label} n'est pas precede`))) continue;
        issues.push(`${keyOf(entry)} : Renovate ne releve pas son ${label}, il ne le suit pas : garder le bloc de l'app sans ligne qui commence par un tiret`);
        continue;
      }
      const [read] = pending.splice(found, 1);
      if (read.paused !== (entry.paused === true)) {
        issues.push(`${keyOf(entry)} : paused vaut ${entry.paused === true}, Renovate lit ${read.paused} : l'ecrire \`paused: true\` en minuscules, sans alias`);
      }
    }
  }
  const read = policyReadByRenovate(source);
  for (const key of ["minor", "major"] as const) {
    const wanted = manifest.defaults.policy?.[key];
    if (wanted !== read[key]) {
      issues.push(`defaults.policy.${key} vaut ${wanted ?? "rien"}, Renovate lit ${read[key] ?? "rien"} : l'ecrire en bloc, une cle par ligne sous policy:`);
    }
  }
  const declared = new Set(manifest.apps.map(keyOf));
  for (const orphan of Object.keys(lock.apps).filter((k) => !declared.has(k))) {
    issues.push(`${orphan} : entree de lock sans app dans le manifeste, a retirer par --prune si l'abandon est definitif`);
  }
  return issues;
}

/**
 * defaults.policy telle que Renovate la relit, par les expressions memes du
 * preset base : c'est elle, et non le YAML, qui decide de l'automerge.
 */
export function policyReadByRenovate(source: string): Policy {
  type CustomManager = { matchStringsStrategy?: string; matchStrings?: string[] };
  const managers = (JSON.parse(readFileSync(RENOVATE_BASE_FILE, "utf8")) as { customManagers?: CustomManager[] }).customManagers ?? [];
  const groups: Record<string, string | undefined> = {};
  for (const pattern of managers.flatMap((m) => (m.matchStringsStrategy === "recursive" ? (m.matchStrings ?? []) : []))) {
    for (const [name, value] of Object.entries(new RegExp(pattern).exec(source)?.groups ?? {})) {
      if (value !== undefined) groups[name] = value;
    }
  }
  return { minor: groups.minorPolicy as Policy["minor"], major: groups.majorPolicy as Policy["major"] };
}

/**
 * Apps dont les gestionnaires du preset base relevent le sha et la version, dans
 * l'ordre du manifeste, avec la pause qu'ils y lisent : c'est elle, et non le
 * YAML, qui decide si Renovate propose des montees. `recursive` applique chaque
 * expression aux correspondances de la precedente et cumule les groupes nommes.
 */
export function appsReadByRenovate(source: string): Record<"source" | "tool", { app: string; paused: boolean }[]> {
  type CustomManager = { matchStringsStrategy?: string; matchStrings?: string[]; depTypeTemplate?: string };
  const managers = (JSON.parse(readFileSync(RENOVATE_BASE_FILE, "utf8")) as { customManagers?: CustomManager[] }).customManagers ?? [];
  const read = (kind: string) => {
    const manager = managers.find((m) => m.depTypeTemplate?.startsWith(kind));
    let layer = [{ text: source, groups: {} as Record<string, string | undefined> }];
    for (const pattern of manager?.matchStrings ?? []) {
      layer = layer.flatMap((f) => [...f.text.matchAll(new RegExp(pattern, "g"))].map((m) => ({ text: m[0], groups: { ...f.groups, ...m.groups } })));
    }
    return layer.filter((f) => f.groups.depName).map((f) => ({ app: f.groups.depName as string, paused: f.groups.paused !== undefined }));
  };
  return { source: read("source"), tool: read("outil ") };
}

/** Version du format de lock que ce moteur sait lire et reecrire. */
// 2 : operations en vol et deploiement en cours. Un moteur en version 1 les
// effacerait en reecrivant le lock, et relancerait ce qui tourne deja.
const LOCK_VERSION = 2;

export function loadLock(file: string): Lock {
  if (!existsSync(file)) return { version: LOCK_VERSION, generatedAt: null, apps: {} };
  const lock = JSON.parse(readFileSync(file, "utf8")) as Lock;
  if (!Number.isInteger(lock.version) || lock.version < 1) {
    throw new Error(`${shown(file)} : version illisible (${JSON.stringify(lock.version)})`);
  }
  // Un moteur plus ancien reecrirait le lock sans les champs qu'il ne connait
  // pas, et les perdrait : c'est ce qui arrive au retour sur une version
  // anterieure de l'outil apres qu'une plus recente a ecrit le lock.
  if (lock.version > LOCK_VERSION) {
    throw new Error(
      `${shown(file)} est en version ${lock.version}, ce moteur ne lit que jusqu'a la version ${LOCK_VERSION} : mettre a jour scalingo-watcher`,
    );
  }
  return lock;
}

/** Ce qui, dans le lock, est un etat : generatedAt n'en fait pas partie. */
const lockState = (lock: Lock) => JSON.stringify([lock.apps, lock.rollout ?? null]);

function saveLock(lock: Lock, before: string): boolean {
  if (lockState(lock) === before) return false;
  lock.generatedAt = new Date().toISOString();
  // La version 2 ne vaut que pour un lock qui porte de quoi la justifier : au
  // repos, il reste lisible par un moteur en version 1, et un retour arriere
  // de l'outil ou un appelant reste epingle plus bas continuent de marcher.
  const holdsFlight = Boolean(lock.rollout) || Object.values(lock.apps).some((v) => v.inflight);
  lock.version = holdsFlight ? LOCK_VERSION : 1;
  if (!lock.rollout) delete lock.rollout;
  writeFileSync(paths.lock, JSON.stringify(lock, null, 2) + "\n");
  return true;
}

async function main() {
  paths = resolvePaths(argv);
  OPT.appFilter = flagValue(argv, "--app");
  const apiToken = process.env.SCALINGO_API_TOKEN;
  loadFgp(paths.fgp);

  const manifest = loadManifest();
  if (OPT.validateOnly) {
    const issues = checkFleetData(readFileSync(paths.manifest, "utf8"), manifest, loadLock(paths.lock));
    if (issues.length > 0) {
      log(`${shown(paths.manifest)} incoherent :`);
      for (const issue of issues) log(`  ${issue}`);
      process.exit(1);
    }
    log(`${shown(paths.manifest)} valide : ${manifest.apps.length} app(s)`);
    return;
  }

  // Les deux propositions ecrivent pr-title.txt et pr-body.md au meme endroit,
  // et leurs workflows poussent sur deux branches distinctes. Les mener ensemble
  // ferait porter a l'une le libelle de l'autre.
  if (OPT.proposeDb && OPT.proposeSecurity) {
    log("--propose-db et --propose-security ecrivent les memes sorties : un passage par proposition.");
    process.exit(1);
  }

  // --validate, --prune et --dry-run n'ecrivent que des fichiers locaux.
  // --propose-security ne lit que le manifeste et les avis de l'amont.
  const offline = OPT.dryRun || OPT.prune || OPT.validateOnly || OPT.proposeSecurity;
  // Le proxy porte l'authentification a lui seul : reclamer en plus un jeton de
  // compte reviendrait a exiger ce qu'on vient justement de retirer du depot.
  if (!apiToken && !fgp && !offline) {
    log("Aucun acces configure.");
    for (const line of accessModes(paths.fgp)) log(line);
    process.exit(1);
  }

  // bearerToken() lit cette variable et rend une chaine vide tant qu'elle
  // n'est pas posee. L'affecter plus bas, apres la branche --adopt, laissait
  // l'amorcage partir sans entete d'authentification et echouer en 401 sur
  // chaque app, sans que rien ne le signale.
  apiTokenRaw = apiToken ?? "";

  const targets = OPT.appFilter ? manifest.apps.filter((a) => a.app.includes(OPT.appFilter!)) : manifest.apps;

  // La proposition ne lit que les bases et n'ecrit que le manifeste. Elle ne
  // tourne pas sous le verrou de la convergence et seul le manifeste en est
  // commite : elle sort donc avant le lock, quelles que soient les autres options.
  if (OPT.proposeDb) {
    if (targets.length === 0) {
      log("aucune app ne correspond au filtre.");
      return;
    }
    log("PROPOSITION DE MONTEES DE BASE\n");
    await proposeDatabaseUpgrades(targets, apiToken ? await bearerToken() : "");
    return;
  }

  // Comme la proposition de montee de base : avant le lock, sans rien deployer,
  // et seul le manifeste en sort modifie. Sans acces a Scalingo, les avis de
  // l'amont et le manifeste suffisant a rendre le verdict.
  if (OPT.proposeSecurity) {
    if (targets.length === 0) {
      log("aucune app ne correspond au filtre.");
      return;
    }
    log("PROPOSITION DE MONTEES DE SECURITE\n");
    await proposeSecurityUpgrades(targets);
    return;
  }

  const lock = loadLock(paths.lock);
  const lockBefore = lockState(lock);

  // Retirer une entree n'est pas anodin : on perd l'historique de deploiement,
  // la derniere sauvegarde et l'eventuelle quarantaine de l'app. Une app sortie
  // du manifeste le temps d'une investigation reviendrait en "premiere prise en
  // charge" et serait redeployee pour rien. D'ou une commande explicite plutot
  // qu'un nettoyage silencieux a chaque passage.
  if (OPT.prune) {
    const declared = new Set(manifest.apps.map(keyOf));
    const orphans = Object.keys(lock.apps).filter((k) => !declared.has(k));
    if (orphans.length === 0) {
      log("Aucune entree orpheline dans le lock.");
      return;
    }
    log(`${orphans.length} entree(s) retiree(s) du lock :`);
    for (const k of orphans) {
      const e = lock.apps[k];
      log(`  ${k} : ${e.tool.version ?? "non epinglee"} @ ${e.source.sha.slice(0, 7) || "?"}`);
      delete lock.apps[k];
    }
    saveLock(lock, lockBefore);
    log(`\n${shown(paths.lock)} mis a jour, ${Object.keys(lock.apps).length} app(s) restantes.`);
    return;
  }

  if (OPT.force && !OPT.appFilter) {
    log("--force redeploierait tout le parc. Restreins la cible avec --app.");
    process.exit(1);
  }
  if (OPT.rebuild && !OPT.appFilter) {
    log("--rebuild referait le build de tout le parc. Restreins la cible avec --app.");
    process.exit(1);
  }
  if (OPT.rebuild && OPT.force) {
    log("--rebuild refait le build en service sans sauvegarde, --force sauvegarde et redeploie : choisis l'un des deux.");
    process.exit(1);
  }

  if (targets.length === 0) {
    log("aucune app ne correspond au filtre.");
    return;
  }

  if (OPT.adopt) {
    // Pas d'echange de jeton ici : reqApi s'authentifie seul, par le proxy ou
    // par bearerToken(). L'echanger de force exigeait un jeton de compte que la
    // configuration par proxy n'a justement pas.
    log(`AMORCAGE DU LOCK depuis l'etat reel (${targets.length} app(s), aucun deploiement)\n`);
    let adoptedCount = 0;
    for (const entry of targets) {
      try {
        const e = await adoptApp(entry);
        lock.apps[keyOf(entry)] = e;
        adoptedCount++;
        const drift = e.tool.version !== entry.tool.version || e.source.sha !== entry.source.sha;
        const shownVersion = e.tool.version ?? `<${entry.tool.env} absente>`;
        log(`  ${keyOf(entry)} : ${shownVersion} @ ${e.source.sha.slice(0, 7)}${drift ? "   <- differe du manifest" : ""}`);
      } catch (err) {
        log(`  ${keyOf(entry)} : releve impossible (${(err as Error).message})`);
      }
    }
    // Un amorcage qui ne releve rien laissait le lock vide en annoncant le
    // contraire, et sortait en 0.
    if (adoptedCount === 0) {
      log(`\nAucune app relevee, ${shown(paths.lock)} laisse en l'etat.`);
      process.exit(1);
    }
    saveLock(lock, lockBefore);
    log(`\n${shown(paths.lock)} amorce, ${adoptedCount}/${targets.length} app(s) relevee(s).`);
    log(`Relance \`node src/apply.ts --dry-run\` pour voir le vrai ecart.`);
    return;
  }


  // Le plan n'ecrit rien mais lit les statuts quand un token est fourni, sinon il
  // annoncerait des deploiements sur des apps eteintes.
  const token = apiToken ? await bearerToken() : "";
  if (OPT.dryRun && !token) log("(sans SCALINGO_API_TOKEN, le plan ignore l'etat reel des apps)\n");

  // Renovate fusionne le manifeste puis s'arrete : il ne repasse jamais sur une
  // app restee en arriere. Et rien ne garantit que le lock decrive encore le
  // parc, puisqu'une variable peut avoir ete changee a la main. La
  // reconciliation traite les deux : elle releve le reel, signale ce qui a
  // bouge hors du watcher, puis laisse l'application converger.
  if ((OPT.reconcile || OPT.rebuild) && !OPT.resume && (token || fgp)) {
    log("RELEVE DE L'ETAT REEL\n");
    let drifts = 0;
    for (const entry of targets) {
      // Releve de toute facon par observePaused, a chaque passage.
      if (entry.paused) continue;
      const key = keyOf(entry);
      const known = lock.apps[key];
      // Une app en vol est au milieu d'un changement : le releve ecraserait ce
      // qu'il faut relire pour le conclure.
      if (known?.inflight) {
        log(`  ${key} : en vol, releve differe a la fin de l'operation`);
        continue;
      }
      let real: LockEntry;
      try {
        // Le repli sur le sha du lock, et non sur celui du manifeste : quand le
        // git_ref du dernier deploiement n'est pas un sha, prendre celui du
        // manifeste fabriquait l'egalite qui fait conclure que la cible est
        // atteinte, et levait la quarantaine sans rien avoir constate.
        real = await adoptApp(entry, log, known?.source.sha || entry.source.sha, known);
      } catch (e) {
        log(`  ${key} : releve impossible (${(e as Error).message})`);
        continue;
      }
      if (known && (known.tool.version !== real.tool.version || known.source.sha !== real.source.sha)) {
        drifts++;
        const was = `${known.tool.version ?? "non epinglee"} @ ${known.source.sha.slice(0, 7) || "?"}`;
        const now = `${real.tool.version ?? "non epinglee"} @ ${real.source.sha.slice(0, 7)}`;
        log(`  ${key} : DERIVE, le lock disait ${was}, le parc dit ${now}`);
      }
      // La quarantaine survit au releve, sinon chaque passage la leverait et on
      // retenterait indefiniment une cible qui echoue. Elle tombe en revanche si
      // l'app a atteint la cible entre-temps, quel qu'en soit le moyen.
      // adoptApp ne releve pas les sauvegardes, qui ne se lisent pas sur l'app :
      // les ecraser par null faisait perdre le point de restauration, c'est-a-dire
      // ce dont on a besoin precisement quand une migration a mal tourne.
      const lost =
        known?.quarantine?.reason === LOST_VERDICT &&
        real.deployment?.id === known.quarantine.deploymentId &&
        real.deployment.status === "success";
      const quarantine = lost
        ? await lostVerdictSettled(entry, manifest, known!.quarantine!)
        : keptQuarantine(real, targetOf(entry), known?.quarantine ?? null);
      lock.apps[key] = afterSurvey(real, known, quarantine);
      if (unbuiltVariables.has(key)) {
        drifts++;
        log(`  ${key} : DERIVE, ${entry.tool.env} changee sans build, version servie gardee au lock`);
      }
    }
    // Sans cette precision, "Aucune derive." precedait la derive d'une app en
    // pause, annoncee juste apres dans l'application.
    const paused = targets.filter((e) => e.paused).length;
    const pausedNote = paused > 0 ? ` ${paused} app(s) en pause, relevee(s) dans l'application.` : "";
    const scope = paused > 0 ? " hors des apps en pause" : "";
    log(drifts === 0 ? `\nAucune derive${scope}.${pausedNote}\n` : `\n${drifts} derive(s) relevee(s)${scope}.${pausedNote}\n`);
  }

  // Apres le releve, qui a pu lever une quarantaine, et sur toutes les apps
  // actives du manifeste : un rebuild rate sur une app hors du filtre --app
  // suspend aussi les autres.
  const suspendedBy = rebuildSuspendedBy(lock, manifest.apps);
  if (OPT.reconcile && suspendedBy) {
    log(`Rebuilds par age suspendus : le dernier a echoue sur ${suspendedBy}, encore en quarantaine.\n`);
  }

  const tally: Record<Outcome, number> = {
    "up-to-date": 0,
    "quarantined-skip": 0,
    deployed: 0,
    rebuilt: 0,
    failed: 0,
    error: 0,
    planned: 0,
    rejected: 0,
    paused: 0,
    "skipped-state": 0,
    started: 0,
  };

  let closed = false;
  let lockChanged = false;
  if (OPT.dryRun) {
    log("PLAN (aucune ecriture)");
    log(`${targets.length} app(s), dans l'ordre du manifest\n`);
    // L'eclaireur est la premiere app REELLEMENT deployee, pas la premiere du
    // manifest. En plan, une app retenue joue ce role pour que la structure de
    // la vague soit visible sans rien deployer.
    let i = 0;
    let scoutDone = false;
    for (; i < targets.length && !scoutDone; i++) {
      const outcome = await launchApp(targets[i], manifest, lock, token, log);
      tally[outcome]++;
      // Un rebuild planifie n'est pas l'eclaireur : il ne validera aucune montee.
      if (outcome === "planned" && !atRestOnTarget(targets[i], lock)) scoutDone = true;
    }
    const rest = targets.slice(i);
    if (rest.length > 0) {
      if (scoutDone) log(`\n${rest.length} app(s) restantes, menees ${DEPLOY_CONCURRENCY} de front.\n`);
      const outcomes = await pool(rest, DEPLOY_CONCURRENCY, async (entry) => {
        // La sortie est accumulee puis rendue d'un bloc : entrelacee, elle
        // deviendrait illisible des deux apps.
        const lines: string[] = [];
        const outcome = await launchApp(entry, manifest, lock, token, (l) => lines.push(l));
        log(lines.join("\n"));
        return outcome;
      });
      for (const o of outcomes) tally[o]++;
    }
  } else {
    // Le lock est ecrit a chaque passage et non a la fin : un job coupe en
    // pleine vague laisse ainsi a commit-lock ce qui est en vol, que le passage
    // suivant reprendra au lieu de tout relancer.
    let written = lockBefore;
    let resume = OPT.resume;
    for (;;) {
      closed = (await runPass(manifest, lock, token, tally, resume)) || closed;
      if (lock.rollout) {
        lock.rollout.notes ??= [];
        mergeNotes(lock.rollout.notes, problems);
      }
      if (saveLock(lock, written)) {
        written = lockState(lock);
        lockChanged = true;
      }
      resume = true;
      // Un passage enchaine attend ce qu'il a lance lui-meme. Une operation
      // lancee en --async a une borne de plusieurs heures : l'attendre ici
      // brulerait des minutes de CI pour rien, un passage --async la conclura.
      if (OPT.async || !inFlight(lock).some(([, v]) => !v.inflight!.async)) break;
      await sleep(POLL_INTERVAL_MS);
    }
    log(lockChanged ? `\n${shown(paths.lock)} mis a jour` : `\n${shown(paths.lock)} inchange`);
  }

  const flying = inFlight(lock);
  log("");
  log(
    `conformes ${tally["up-to-date"]}  deployees ${tally.deployed}  refaites ${tally.rebuilt}  echecs ${tally.failed}  ` +
      `interrompues ${tally.error}  quarantaine ${tally["quarantined-skip"]}  ` +
      `rejetees ${tally.rejected}  en pause ${tally.paused}  ` +
      `non deployables ${tally["skipped-state"]}  planifiees ${tally.planned}  ` +
      `lancees ${tally.started}  en vol ${flying.length}`,
  );
  if (flying.length > 0) {
    log(`\n${flying.length} app(s) en vol, conclues par un passage suivant :`);
    for (const [key, v] of flying) log(`  ${key} : ${flightLabel(v.inflight!)}`);
  }

  // Une reprise ne fait qu'avancer un deploiement : elle ne releve ni les avis,
  // ni les bases, ni les echeances. Reecrire le tableau de bord sans eux
  // ferait retomber son marqueur sur "sain" et sonner l'equipe a tort. Elle ne
  // le reecrit donc qu'a la fermeture du deploiement, avec tout le reste.
  if (OPT.resume && !closed) {
    log(`\nReprise : audits et tableau de bord a la fin du deploiement.`);
    if (tally.failed > 0 || tally.error > 0) process.exit(1);
    return;
  }

  // Le tableau de bord dit aussi ce que les reprises de ce deploiement n'ont
  // pas mene a bien : elles ne l'ont pas reecrit elles-memes.
  mergeNotes(problems, closedNotes);
  if (lock.rollout?.notes) mergeNotes(problems, lock.rollout.notes);

  if (!OPT.resume) await applyDatabases(targets, token);

  await checkExploited(targets, lock);
  await checkAdvisories(targets, lock);
  await checkLifecycle(targets, lock);
  await checkDatabases(targets, token);
  await checkRuntimes(targets, lock);

  // Une surveillance silencieuse doit dire qu'elle a regarde, sinon son silence
  // se confond avec son absence.
  const stacksSeen = [...stackCache.values()].reduce((n, m) => n + m.size, 0);
  if (warnings.length === 0) {
    log(
      stacksSeen > 0
        ? `\nAucune echeance. ${stacksSeen} stack(s) confrontes sur ${stackCache.size} region(s), ${dbChecked} base(s) relevee(s).`
        : `\nAucune echeance de stack verifiee : aucun stack n'a pu etre lu.`,
    );
  }


  if (security.length > 0) {
    log(`\n${security.length} faille(s) activement exploitee(s) :`);
    for (const { key, detail } of security) log(`  ${key} : ${detail}`);
    log(`Monter la version sans attendre le delai de decantation.`);
  }

  // Comme pour les stacks : un amont sans avis sur les versions en service et un
  // releve en panne rendraient sinon le meme silence.
  const noticed = [...observedAdvisories].filter(
    ([, a]) => !a.verdict || a.verdict.hits.length > 0 || a.verdict.unreadable.length > 0,
  );
  if (noticed.length > 0) {
    log(`\n${noticed.length} application(s) au regard des avis de leur amont :`);
    for (const [key, a] of noticed) log(`  ${key} : ${advisoryLine(a)}`);
    if (fixableAdvisories().length > 0) log(`\`--propose-security\` ouvre la pull request qui porte la montee.`);
  }
  if (advisoriesUnread.size > 0) {
    log(`\nAvis illisibles sur ${[...advisoriesUnread].join(", ")} : aucun verdict de securite sur cet amont.`);
  } else if (noticed.length === 0 && advisoriesRead.size > 0) {
    const total = [...advisoriesRead.values()].reduce((n, c) => n + c, 0);
    log(`\nAucun avis amont ne porte sur les versions en service. ${total} avis confrontes sur ${advisoriesRead.size} depot(s).`);
  }

  // Les fins de support proches sont deja parties dans les echeances, qui
  // nomment elles-memes le support long en cours : les repeter ici dirait deux
  // fois la meme chose. Ne restent donc que le support long plus recent sans
  // echeance, qui n'est pas une date mais une decision a instruire, et les deux
  // formes d'ignorance, une version qu'aucune ligne de la source ne porte et une
  // ligne dont elle ne date pas la fin. Aucune des deux n'est un "supporte", et
  // les taire les ferait compter parmi les lignes que rien ne menace.
  const remarked = [...observedLifecycle].filter(([, l]) =>
    l.verdict
      ? (l.verdict.nextLts !== null || l.verdict.eol === null) && !lifecycleDue(l.verdict)
      : lifecycleRead.has(l.product),
  );
  if (remarked.length > 0) {
    log(`\n${remarked.length} application(s) au regard de la fin de vie de leur ligne :`);
    for (const [key, l] of remarked) log(`  ${key} : ${lifecycleLine(l)}`);
    if (remarked.some(([, l]) => l.verdict?.nextLts)) {
      log(`Changer de ligne se decide en pull request.`);
    }
  }
  const due = [...observedLifecycle.values()].filter((l) => l.verdict && lifecycleDue(l.verdict)).length;
  if (lifecycleUnread.size > 0) {
    log(`\nFin de vie illisible sur ${[...lifecycleUnread].join(", ")} : aucun verdict de ligne sur cet outil.`);
  } else if (remarked.length === 0 && due === 0 && lifecycleRead.size > 0) {
    const total = [...lifecycleRead.values()].reduce((n, c) => n + c, 0);
    log(`\nAucune ligne en service n'approche de sa fin de support. ${total} ligne(s) relevee(s) sur ${lifecycleRead.size} produit(s).`);
  }

  if (warnings.length > 0) {
    log(`\n${warnings.length} echeance(s) a prevoir :`);
    for (const { key, detail } of warnings) log(`  ${key} : ${detail}`);
  }

  const wanted = new Map(targets.map((e) => [keyOf(e), { sha: e.source.sha, version: e.tool.version }]));
  const declared = new Set(manifest.apps.map(keyOf));
  const orphans = Object.keys(lock.apps).filter((k) => !declared.has(k));
  if (orphans.length > 0) {
    log("");
    log(`${orphans.length} entree(s) de lock sans app correspondante dans le manifeste :`);
    for (const k of orphans) log(`  ${k}`);
    log(`Un passage --prune les retire du lock si l'abandon est definitif.`);
  }

  const stuck = Object.entries(lock.apps).filter(([k, v]) => {
    if (!v.quarantine) return false;
    const t = wanted.get(k);
    return t ? sameTarget(v.quarantine.target, t) : true;
  });
  if (stuck.length > 0) {
    log(`\n${stuck.length} app(s) en quarantaine :`);
    for (const [k, v] of stuck) log(`  ${k} : ${v.quarantine!.reason} (cible ${v.quarantine!.target.version})`);
    log(`Corriger la cible au manifeste, ou relancer avec --force une fois la cause levee.`);
    if (stuck.some(([, v]) => v.quarantine!.rebuild)) {
      log(`Une quarantaine qui suspend les rebuilds se leve par --rebuild --app, sans sauvegarde, quand sa cible est le build en service.`);
    }
  }

  if (!OPT.dryRun) await writeIncident(lock, targets);

  if (tally.failed > 0 || tally.error > 0) process.exit(1);
}

// Le fichier est aussi importe par test/test.ts, qui exerce backupAddon contre un
// fetch simule. Sans ce garde, l'import lancerait une convergence sur le parc.
if (import.meta.main) {
  main().catch((e) => {
    log(`\nEchec: ${(e as Error).message}`);
    process.exit(1);
  });
}
