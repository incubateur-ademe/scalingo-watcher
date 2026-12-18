/**
 * Tests des fonctions pures et de la coherence interne.
 *
 * Le reste du projet ne peut pas etre teste sans toucher Scalingo : ces tests
 * couvrent ce qui se verifie hors ligne, c'est-a-dire la comparaison de
 * versions, la reconnaissance des depots amont, et les invariants qui ont deja
 * lache en silence.
 *
 *   node test/test.ts
 */

import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Ajv2020 } from "ajv/dist/2020.js";
import { parse, parseDocument, stringify } from "yaml";
import {
  backupAddon,
  buildpacksDropped,
  buildpacksLost,
  describeAdvisoryProposal,
  describeProposal,
  describeTools,
  elapsedSince,
  isBranchRef,
  isRepoRef,
  isShaRef,
  keptBuild,
  keptQuarantine,
  loadLock,
  LOST_VERDICT,
  parseBuildpackRef,
  policyReadByRenovate,
  readManifest,
  inRebuildWindow,
  rebuildPlan,
  rebuildRefusal,
  rebuildSuspendedBy,
  REBUILD_AFTER_DAYS,
  RENAMED_FIELDS,
  resolveAliases,
  rolloutFingerprint,
  runningVersionUnknown,
  scoutAfter,
  settleOf,
  staleBuildDays,
  type ScoutState,
  targetGoesBack,
  targetReached,
  writeOptions,
} from "../src/apply.ts";
import { resolveLatest, upstreamKey, upstreamsDeclared } from "../src/audit.ts";
import { readRuntimes } from "../src/build-log.ts";
import jvmCommon, {
  cmpJdk,
  forecastJdk,
  inventoryTarget,
  readSelector,
  resolveJdk,
  upstreamLag,
  type Fetched,
  type Inventory,
} from "../src/buildpacks/jvm-common.ts";
import proxyBuildpack from "../src/buildpacks/oauth2-proxy.ts";
import { type ActionInputs, checkCallers, type InputsAt, LOCK_GROUP, misalignedRefs } from "../src/callers.ts";
import { renderManifest } from "../src/init.ts";
import { compose, matrixPayload, slackPayload, teamsPayload } from "../src/notify.ts";
import { apiScopes, backupScopes, deniedByProxy } from "../src/fgp-scopes.ts";
import { DEFAULT_FGP_URL, flagValue, flagValues, outFile, resolvePaths } from "../src/options.ts";
import {
  compareLines,
  EOL_WARNING_DAYS,
  judgeAdvisories,
  judgeLifecycle,
  lifecycleDue,
  pinnedVersion,
  readRange,
  toolName,
  upstreamOf,
  versionOfTag,
  type Line,
} from "../src/upstream.ts";
import { TOOLS } from "../src/tools/index.ts";

const SRC = join(import.meta.dirname, "..", "src");
const FIXTURES = join(import.meta.dirname, "fixtures");

let failures = 0;
let passed = 0;

function check(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a === b) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failures++;
    console.log(`  ECHEC ${name}\n        obtenu  ${a}\n        attendu ${b}`);
  }
}

console.log("\nCoherence des constats de l'audit");

const audit = readFileSync(join(SRC, "audit.ts"), "utf8");

// La table etant desormais unique, ces controles verifient qu'aucun constat
// n'est emis sous un nom absent de cette table, seule erreur encore possible.
const tableSrc = audit.slice(audit.indexOf("const FINDINGS = ["), audit.indexOf("] as const;"));
const declaredKinds = new Set([...tableSrc.matchAll(/\["([a-z-]+)",/g)].map((m) => m[1]));
const emittedKinds = new Set([...audit.matchAll(/push\("([a-z-]+)"/g)].map((m) => m[1]));

check("aucun constat emis hors de la table", [...emittedKinds].filter((k) => !declaredKinds.has(k)), []);
check("aucun doublon dans la table", declaredKinds.size, [...tableSrc.matchAll(/\["([a-z-]+)",/g)].length);
check("la table n'a pas de constat vide", [...tableSrc.matchAll(/\["([a-z-]+)",\s*(?:"[^"]*"|`[^`]*`)/g)].length, declaredKinds.size);

console.log("\nGardes d'acces");

// La validation des pull requests tourne sans acces a Scalingo : toute etape
// qui interroge la plateforme doit se taire plutot que d'echouer.
const apply = readFileSync(join(SRC, "apply.ts"), "utf8");
const hasGuard = (name: string) => {
  const i = apply.indexOf(`async function ${name}(`);
  return i >= 0 && /!token && !fgp/.test(apply.slice(i, i + 900));
};
for (const name of ["applyDatabases", "checkDatabases", "proposeDatabaseUpgrades"]) {
  check(`${name} refuse de travailler sans acces`, hasGuard(name), true);
}

// bearerToken() rend une chaine vide tant qu'apiTokenRaw n'est pas posee. Posee
// apres la branche --adopt, l'amorcage partait sans entete d'authentification,
// se faisait refuser chaque app, et annoncait quand meme un lock amorce.
const tokenSetAt = apply.indexOf("apiTokenRaw = apiToken");
const adoptBranchAt = apply.indexOf("if (OPT.adopt) {");
check("le jeton est pose avant la branche --adopt", tokenSetAt > 0 && tokenSetAt < adoptBranchAt, true);

// L'amorcage passe par reqApi, qui s'authentifie seul par le proxy ou par le
// jeton de compte. Echanger le jeton sur ce chemin exigeait un jeton de compte
// que la configuration par proxy n'a pas, et faisait echouer l'amorcage.
const adoptBody = apply.slice(adoptBranchAt, apply.indexOf("// Le plan n'ecrit rien"));
check("l'amorcage n'echange pas de jeton lui-meme", /exchangeToken\(/.test(adoptBody), false);
check("l'amorcage compte ce qu'il a releve", /adoptedCount === 0/.test(adoptBody), true);

console.log("\nChamps lus sur les objets du lock");

// `q.since` a ete lu pendant des mois sur un objet dont le champ s'appelle
// `at` : ce chemin ne s'emprunte qu'avec une app en quarantaine, et rien ne
// verifiait les types. Les noms sont relus dans la declaration plutot que
// recopies ici, pour qu'ajouter un champ au lock n'oblige pas a toucher ce test.
const lockEntry = apply.slice(apply.indexOf("type LockEntry = {"), apply.indexOf("type Lock = {"));

const literalFields = (decl: string, pattern: RegExp, source: string): Set<string> => {
  const line = pattern.exec(source)?.[1];
  const literal = line && /\{(.+)\}/.exec(line);
  if (!literal) throw new Error(`declaration de ${decl} introuvable ou non litterale`);
  return new Set([...literal[1].matchAll(/(\w+)\??\s*:/g)].map((m) => m[1]));
};

const FIELDS: Record<string, Set<string>> = {
  quarantine: literalFields("quarantine", /^ {2}quarantine: (.+);$/m, lockEntry),
  backup: literalFields("backup", /^ {2}backup: (.+);$/m, lockEntry),
  deployment: literalFields("deployment", /^ {2}deployment: (.+);$/m, lockEntry),
  target: literalFields("Target", /^type Target = (.+);$/m, apply),
};

// Deux formes a couvrir : l'acces direct `entry.quarantine.at`, et l'alias
// `const q = entry!.quarantine!` suivi de `q.at`, qui est celle par laquelle le
// defaut est passe.
const unknownFields: string[] = [];
for (const [file, src] of [["apply.ts", apply], ["audit.ts", audit]] as const) {
  for (const [objectName, fields] of Object.entries(FIELDS)) {
    for (const m of src.matchAll(new RegExp(`\\.${objectName}[!?]*\\.(\\w+)`, "g"))) {
      if (!fields.has(m[1])) unknownFields.push(`${file} : .${objectName}.${m[1]}`);
    }
    for (const [, alias] of src.matchAll(new RegExp(`const (\\w+) = [^;\\n]*\\.${objectName}[!?]*;`, "g"))) {
      for (const m of src.matchAll(new RegExp(`\\b${alias}[!?]*\\.(\\w+)`, "g"))) {
        if (!fields.has(m[1])) unknownFields.push(`${file} : ${alias}.${m[1]}, alias de ${objectName}`);
      }
    }
  }
}
check("aucun champ inconnu lu sur les objets du lock", unknownFields, []);

// Le bloc du rapport d'incident nomme explicitement, parce que c'est le seul
// qui ne s'execute qu'en presence d'une app en quarantaine : une erreur y reste
// invisible tant que le parc va bien, et se declare le jour ou il va mal.
const quarantineBlock = apply.slice(
  apply.indexOf("for (const [key, entry] of quarantined) {"),
  apply.indexOf("Une application en quarantaine est laissee telle quelle"),
);
const readByReport = [...quarantineBlock.matchAll(/\bq\.(\w+)/g)].map((m) => m[1]);
check(
  "le rapport d'incident ne lit que des champs declares",
  [...new Set(readByReport)].filter((c) => !FIELDS.quarantine.has(c)),
  [],
);
check("le rapport d'incident date la mise en quarantaine", readByReport.includes("at"), true);

console.log("\nSauvegarde");

const srcBackupAddon = apply.slice(
  apply.indexOf("async function backupAddon("),
  apply.indexOf("// ---------------------------------------------------------------- deploiement"),
);

// Demander une sauvegarde sans regarder s'il en tourne deja une a fige le parc
// entier le 2026-09-23 : db-api refuse la seconde, le watcher n'a aucune memoire
// de la premiere, et chaque passage reconduisait le blocage.
check(
  "la sauvegarde n'est demandee qu'a defaut d'une sauvegarde en cours",
  /existing[^;]*await requestBackup\(\)/.test(srcBackupAddon),
  true,
);
// L'age de la sauvegarde adoptee est le chiffre qui dit si l'attente a un sens.
const born = "2026-11-09T00:00:30Z";
check("sous la minute, l'age reste vague", elapsedSince(born, Date.parse("2026-11-09T00:00:50Z")), "moins d'une minute");
check("sous l'heure, l'age est en minutes", elapsedSince(born, Date.parse("2026-11-09T00:42:30Z")), "42 min");
check("au-dela, l'age est en heures", elapsedSince(born, Date.parse("2026-11-09T03:33:00Z")), "3 h 32 min");
check("un horodatage illisible le dit", elapsedSince("pas une date"), "date illisible");
check("un maintenant illisible le dit aussi", elapsedSince(born, Date.parse("pas une date")), "date illisible");
check("le refus de sauvegarde concurrente est rattrape", /a backup is running/i.test(srcBackupAddon), true);

// Ce rattrapage lit le corps de la reponse, que req() ecrasait dans son message.
check("req expose le corps d'un refus", /\{ status: res\.status, body\b/.test(apply), true);

console.log("\nEclaireur");

// L'eclaireur se decide desormais d'un passage a l'autre : ses regles sont une
// fonction pure, exercee ici sur son comportement plutot que relue dans le texte.
const fresh: ScoutState = { scout: null, scoutPassed: false, interruptedScouts: 0, stopped: null };
check("le plafond d'interruptions vaut deux", /MAX_INTERRUPTED_SCOUTS = 2;/.test(apply), true);
check("une app lancee devient l'eclaireur", scoutAfter(fresh, "osc-fr1/a", "started").scout, "osc-fr1/a");
check("un eclaireur deploye ouvre la vague", scoutAfter(fresh, "osc-fr1/a", "deployed").scoutPassed, true);
// Une interruption ne dit rien de la cible, contrairement a un echec. Les
// confondre laissait une base lente sur la premiere app bloquer tout le parc.
check(
  "un echec sur l'eclaireur arrete la vague",
  scoutAfter(fresh, "osc-fr1/a", "failed").stopped !== null,
  true,
);
const onceInterrupted = scoutAfter({ ...fresh, scout: "osc-fr1/a" }, "osc-fr1/a", "error");
check(
  "une interruption isolee ne l'arrete pas, et libere le role",
  [onceInterrupted.stopped, onceInterrupted.scout, onceInterrupted.interruptedScouts],
  [null, null, 1],
);
check(
  "deux interruptions d'affilee l'arretent",
  /acces a Scalingo en cause/.test(scoutAfter(onceInterrupted, "osc-fr1/b", "error").stopped ?? ""),
  true,
);
check("le compteur retombe hors interruption", scoutAfter(onceInterrupted, "osc-fr1/b", "up-to-date").interruptedScouts, 0);
// Une lecture qui passe ne dit pas qu'une ecriture passerait.
check("une app en pause ne rompt pas la serie", scoutAfter(onceInterrupted, "osc-fr1/b", "paused").interruptedScouts, 1);
check(
  "un eclaireur deja passe n'est plus remis en cause",
  scoutAfter({ ...fresh, scout: "osc-fr1/a", scoutPassed: true }, "osc-fr1/b", "failed").stopped,
  null,
);

console.log("\nMarqueur d'etat du tableau de bord");

// Le workflow decide de prevenir l'equipe a partir de ce marqueur. S'il
// disparaissait du rapport, l'action retomberait silencieusement sur "sain".
const markers = [...apply.matchAll(/<!-- etat: \$\{[^}]+\} -->/g)].length;
check("le rapport pose un marqueur d'etat", markers, 1);
const action = readFileSync(join(import.meta.dirname, "..", "actions", "signaler", "action.yml"), "utf8");
check("l'action lit ce marqueur", /<!-- etat: sain -->/.test(action), true);

// Le parc de test porte toujours une echeance de base, qui leve le marqueur a
// elle seule : la contribution des avis amont se verifie donc ici, dans les
// termes du marqueur, et non sur le rapport rendu.
const markerTerms = apply.slice(
  apply.indexOf("const nothingToReport ="),
  apply.indexOf("const lines: string[] = await describeTools"),
);
check("une faille corrigeable leve le marqueur", /fixable\.length === 0/.test(markerTerms), true);

// Le pied est reecrit a chaque passage et retire avant de comparer. Renommer
// une de ses lignes d'un cote seulement ne casse rien de visible : le tableau
// parait simplement changer a chaque passage, et sa date de dernier changement
// se remet a jour sans que le parc ait bouge.
const writtenFooter = [...action.matchAll(/\\n(Dernier [a-z]+) : /g)].map((m) => m[1]).sort();
const ignoredFooter = [...action.matchAll(/\/\^(Dernier [a-z]+) : \/d/g)].map((m) => m[1]).sort();
check("le pied ecrit est celui que la comparaison ignore", writtenFooter, ignoredFooter);
check("le pied porte le changement et le passage", writtenFooter, ["Dernier changement", "Dernier passage"]);

console.log("\nNotification des changements d'etat");

// Le rapport commence par les tableaux du parc : envoyer son debut faisait
// porter a la notification un morceau de tableau, jamais ce qui demande une
// intervention.
{
  const received: unknown[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push(JSON.parse(body));
      res.end("{}");
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const dir = mkdtempSync(join(tmpdir(), "scalingo-watcher-notify-"));
  const report = join(dir, "incident.md");
  writeFileSync(
    report,
    ["## Metabase", "", "| App | Version |", "| --- | --- |", ...Array.from({ length: 80 }, (_, i) => `| app-${i} | v0.63.18 |`), "",
      "<!-- etat: intervention -->", "", "## Ce qui demande une intervention", "", "- **osc-fr1/app-7** : deploiement en echec", ""].join("\n"),
  );
  const notify = join(SRC, "notify.ts");
  await new Promise<void>((done, fail) =>
    execFile(process.execPath, [notify], {
      env: { ...process.env, STATE: "changed", ISSUE: "3", REPORT: report, REPO_URL: "https://github.com/o/r", RUN_URL: "https://github.com/o/r/actions/runs/1", SLACK_WEBHOOK: `http://127.0.0.1:${port}/` },
    }, (e) => (e ? fail(e) : done())),
  );
  server.close();
  rmSync(dir, { recursive: true, force: true });
  const text = (received[0] as { text?: string } | undefined)?.text ?? "";
  check(
    "la notification porte ce qui suit le marqueur, et pas les tableaux",
    [received.length, text.includes("osc-fr1/app-7 : deploiement en echec") || text.includes("**osc-fr1/app-7** : deploiement en echec"), text.includes("| app-0 |"), text.includes("<!--")],
    [1, true, false, false],
  );
}

{
  const read = (text: string) => () => text;
  const env = { REPO_URL: "https://github.com/o/r", RUN_URL: "https://github.com/o/r/actions/runs/1", ISSUE: "4" };
  check(
    "un suivi ouvert sur un parc sain le dit",
    compose({ ...env, STATE: "opened", REPORT: "x" }, read("## Metabase\n\n<!-- etat: sain -->\n")).detail,
    "Rien a signaler sur le parc.",
  );
  check(
    "un retour a la normale le dit sans lire le rapport",
    compose({ ...env, STATE: "resolved" }, () => { throw new Error("rapport lu"); }).detail,
    "Plus rien a signaler sur le parc.",
  );
  check("sans numero d'issue, seul le lien d'execution reste", compose({ ...env, ISSUE: "", STATE: "resolved" }, read("")).links.map((l) => l.label), ["Execution"]);
  const m = compose({ ...env, STATE: "changed", REPORT: "x" }, read("<!-- etat: intervention -->\n- **a** : <b>echec</b> & \"x\""));
  check("la carte Teams est une carte adaptative avec ses liens", [teamsPayload(m).attachments[0].contentType, teamsPayload(m).attachments[0].content.actions.length], ["application/vnd.microsoft.card.adaptive", 2]);
  check("le message Matrix echappe le HTML du rapport", matrixPayload(m).formatted_body.includes("&lt;b&gt;echec&lt;/b&gt; &amp; &quot;x&quot;"), true);
  check("le message Slack porte le titre et les URL nues", slackPayload(m).text.split("\n").filter((l) => l.startsWith("*") || l.includes(" : https://")).length, 3);
}

console.log("\nBattement de la veille de silence");

// Les notifications partent du job de reconciliation. Refuse pour facturation,
// il ne demarre plus et ne previent personne. Le battement est le seul signal
// qui sort de GitHub quand le parc a ete regarde, et c'est son absence qui fait
// alerter le service de veille.
{
  type Step = { id?: string; name?: string; if?: string; env?: Record<string, string>; run?: string };
  const reconcile = parse(readFileSync(join(import.meta.dirname, "..", "actions", "reconcile", "action.yml"), "utf8")) as {
    inputs: Record<string, { required?: boolean } | null>;
    runs: { steps: Step[] };
  };
  const steps = reconcile.runs.steps;
  const at = (name: string) => steps.findIndex((s) => s.name === name);
  const signal = steps[at("signaler")];
  const beat = steps[at("battement")];
  // Requis comme les autres secrets, pour que validate refuse un appelant qui
  // l'oublie. Vide, il ne fait rien battre.
  check("l'URL de battement est un input requis, comme les autres secrets", reconcile.inputs["heartbeat-url"]?.required, true);
  check("le battement lit cet input", beat?.env?.HEARTBEAT_URL, "${{ inputs.heartbeat-url }}");
  check("le battement suit la publication du tableau de bord", [at("signaler") >= 0, at("battement") > at("signaler"), signal?.id], [true, true, "signaler"]);
  // Sans always(), un passage avec une app en echec ne battrait pas alors que
  // le parc a ete regarde. Sans les filtres sur l'evenement et la tentative, un
  // lancement a la main ou la relance d'un vieux run masquerait un cron arrete.
  // Compare a l'identique : un || glisse entre deux termes les garderait tous.
  check(
    "seule la premiere tentative d'un passage planifie dont le tableau de bord est publie bat",
    beat?.if,
    "${{ always() && github.event_name == 'schedule' && github.run_attempt == '1' && steps.signaler.outcome == 'success' && steps.signaler.outputs.state != 'skipped' }}",
  );
  const outputs = (parse(action) as { outputs?: Record<string, { value?: string }> }).outputs ?? {};
  check(
    "l'action expose l'etat que le battement lit, skipped compris",
    [outputs.state?.value, /echo "state=skipped" >> "\$GITHUB_OUTPUT"/.test(action)],
    ["${{ steps.issue.outputs.state }}", true],
  );

  const hits: string[] = [];
  const server = createServer((req, res) => {
    const url = req.url ?? "";
    hits.push(url);
    if (url.startsWith("/refuse")) res.writeHead(404);
    else if (url.startsWith("/redirige")) res.writeHead(301, { Location: "/apres-redirection" });
    else if (url.startsWith("/occupe")) res.writeHead(503, { "Retry-After": "3600" });
    res.end("OK");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), "scalingo-watcher-battement-"));
  let runs = 0;
  const runBeat = (urls: string, extra: Record<string, string> = {}) =>
    new Promise<{ status: number; out: string; summary: string; hits: string[] }>((done) => {
      const summary = join(dir, `resume-${++runs}.md`);
      writeFileSync(summary, "");
      const before = hits.length;
      // Le delai coupe un curl qui dormirait le temps d'un Retry-After.
      const options = { timeout: 20_000, env: { ...process.env, ...extra, HEARTBEAT_URL: urls, GITHUB_STEP_SUMMARY: summary } };
      execFile("bash", ["-e", "-c", beat?.run ?? "exit 9"], options, (e, stdout, stderr) =>
        done({
          status: e ? (typeof e.code === "number" ? e.code : 1) : 0,
          out: `${stdout}${stderr}`,
          summary: readFileSync(summary, "utf8"),
          hits: hits.slice(before),
        }),
      );
    });

  const leaks = (r: { out: string; summary: string }) => /cle-secrete|moi:/.test(`${r.out}${r.summary}`);
  const one = await runBeat(`${base}/ping/cle-secrete?status=ok`);
  check(
    "le battement atteint l'URL entiere, sans afficher que son hote",
    [one.status, one.hits, one.out.includes(`battement recu par 127.0.0.1:${port}`), one.summary.includes(`Battement recu par 127.0.0.1:${port}.`), leaks(one)],
    [0, ["/ping/cle-secrete?status=ok"], true, true, false],
  );
  const hidden = await runBeat(`http://moi:cle-secrete@127.0.0.1:${port}/ping ${base}?cle-secrete ${base}#cle-secrete`);
  check(
    "identifiants, requete et fragment sans chemin restent caches",
    [hidden.status, hidden.hits.length, hidden.out.split(`battement recu par 127.0.0.1:${port}\n`).length - 1, leaks(hidden)],
    [0, 3, 3, false],
  );
  const two = await runBeat(`  ${base}/premier \n\t${base}/second\r\n${base}/troisieme\r\n`);
  check(
    "plusieurs URL separees par des blancs battent chacune, fins de ligne Windows comprises",
    [two.status, two.hits, /::warning::/.test(two.out)],
    [0, ["/premier", "/second", "/troisieme"], false],
  );
  const none = await runBeat(" \r\n ");
  check(
    "sans URL, rien ne part et le run le dit",
    [none.status, none.hits, /aucune veille de silence configuree/.test(none.out), /Aucune veille de silence configuree/.test(none.summary)],
    [0, [], true, true],
  );
  const refused = await runBeat(`${base}/refuse/cle-secrete ${base}/accepte`);
  check(
    "un battement refuse avertit sans faire echouer le job ni arreter les suivants",
    [
      refused.status,
      refused.hits,
      refused.out.includes(`::warning::battement refuse ou perdu par 127.0.0.1:${port}`),
      refused.summary.includes(`Battement refuse ou perdu par 127.0.0.1:${port}.`),
      leaks(refused),
    ],
    [0, ["/refuse/cle-secrete", "/accepte"], true, true, false],
  );
  const redirected = await runBeat(`${base}/redirige/cle-secrete`);
  check(
    "une redirection est suivie jusqu'au service",
    [redirected.status, redirected.hits, redirected.out.includes(`battement recu par 127.0.0.1:${port}`), leaks(redirected)],
    [0, ["/redirige/cle-secrete", "/apres-redirection"], true, false],
  );
  const busy = await runBeat(`${base}/occupe`);
  check(
    "un Retry-After d'une heure ne retient pas le job",
    [busy.status, busy.hits.length > 0, /::warning::battement refuse ou perdu/.test(busy.out)],
    [0, true, true],
  );
  // curl 8.18 sort en 0 sur ce 503 quand il renonce a reessayer, le curl du
  // poste peut sortir en 22. Le faux curl rejoue le premier cas partout, sur
  // plusieurs codes, pour qu'une garde reduite au seul 503 ne passe pas.
  const fake = join(dir, "faux-curl");
  mkdirSync(fake);
  writeFileSync(join(fake, "curl"), '#!/bin/sh\nprintf %s "$FAUX_CODE"\n', { mode: 0o755 });
  const codes = ["204", "503", "429", "301", "000"];
  const lying: unknown[] = [];
  for (const code of codes) {
    const r = await runBeat(`${base}/occupe`, { PATH: `${fake}:${process.env.PATH}`, FAUX_CODE: code });
    lying.push([code, r.status, r.out.includes("::warning::battement refuse ou perdu"), r.out.includes("battement recu")]);
  }
  check(
    "seul un code HTTP final en 2xx est recu, meme quand curl sort en 0",
    lying,
    codes.map((code) => [code, 0, code !== "204", code === "204"]),
  );
  // Sans -g, curl developpe [] et {} et affiche l'URL entiere sur un motif
  // invalide.
  const globbed = await runBeat(`${base}/ping/cle-secrete[1 ${base}/ping/{cle,secrete}`);
  check(
    "crochets et accolades partent tels quels, sans afficher l'URL",
    [globbed.status, globbed.hits, globbed.out.split(`battement recu par 127.0.0.1:${port}\n`).length - 1, leaks(globbed)],
    [0, ["/ping/cle-secrete[1", "/ping/{cle,secrete}"], 2, false],
  );
  const malformed = await runBeat(`http:///cle-secrete http://moi:cle#secrete@127.0.0.1:${port}/ping ${base}/accepte`);
  check(
    "une URL mal formee n'est pas envoyee, et rien de son secret n'est affiche",
    [
      malformed.status,
      malformed.hits,
      malformed.out.split("::warning::battement non envoye, une URL de HEARTBEAT_URL est mal formee\n").length - 1,
      malformed.summary.split("Battement non envoye, une URL de HEARTBEAT_URL est mal formee.\n").length - 1,
      malformed.out.includes(`battement recu par 127.0.0.1:${port}`),
      leaks(malformed),
    ],
    [0, ["/accepte"], 2, 2, true, false],
  );
  server.close();
  rmSync(dir, { recursive: true, force: true });
}

console.log("\nConsignation du lock");

// git diff ignore un fichier non suivi : un lock cree par le passage etait
// annonce inchange et jamais commite.
{
  const step = (parse(readFileSync(join(import.meta.dirname, "..", "actions", "commit-lock", "action.yml"), "utf8")) as {
    runs: { steps: Array<{ run: string }> };
  }).runs.steps[0].run;
  const dir = mkdtempSync(join(tmpdir(), "scalingo-watcher-lock-"));
  // Isole de la configuration git de la machine : une signature imposee par
  // elle ferait echouer le test pour une raison etrangere a l'action.
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(dir, "init", "-q", "--bare", "-b", "main", "remote.git");
  git(dir, "clone", "-q", join(dir, "remote.git"), "work");
  const work = join(dir, "work");
  git(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  git(work, "push", "-q", "origin", "HEAD:main");
  writeFileSync(join(work, "lock.json"), "{}\n");
  const result = spawnSync("bash", ["-c", step], {
    cwd: work,
    encoding: "utf8",
    env: { ...gitEnv, LOCK_PATH: "lock.json", MESSAGE: "chore(lock): premier lock", GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "main" },
  });
  const pushed = git(join(dir, "remote.git"), "ls-tree", "--name-only", "main").trim().split("\n");
  check("un lock cree par le passage est commite et pousse", [result.status, pushed], [0, ["lock.json"]]);
  const again = spawnSync("bash", ["-c", step], {
    cwd: work,
    encoding: "utf8",
    env: { ...gitEnv, LOCK_PATH: "lock.json", MESSAGE: "x", GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "main" },
  });
  check("un lock deja commite et inchange n'est pas recommite", [again.status, /lock inchange/.test(again.stdout)], [0, true]);

  // Deux ecritures concurrentes se soldaient toujours par un echec : le rebase
  // conflicte, et comme le conflit est deterministe les trois tentatives
  // echouent a l'identique. Constate le 2026-10-30 sur le parc, un cron parti
  // quatorze secondes apres la fin d'une vague qui venait d'ecrire le lock.
  const lockAt = (at: string) => `${JSON.stringify({ version: 1, generatedAt: at, apps: {} }, null, 2)}\n`;
  const commitLock = (args: { ours: string; theirs?: string; autre?: boolean }) => {
    const b = mkdtempSync(join(tmpdir(), "scalingo-watcher-lock-"));
    git(b, "init", "-q", "--bare", "-b", "main", "remote.git");
    const bare = join(b, "remote.git");
    git(b, "clone", "-q", bare, "work");
    const w = join(b, "work");
    const commitHere = (cwd: string, ...files: string[]) =>
      git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x", "--", ...files);
    writeFileSync(join(w, "lock.json"), lockAt("2026-10-30T12:00:00.000Z"));
    writeFileSync(join(w, "README"), "depart\n");
    git(w, "add", "lock.json", "README");
    commitHere(w, "lock.json", "README");
    git(w, "push", "-q", "origin", "HEAD:main");

    // Le passage concurrent, pousse depuis un autre clone pendant que le notre
    // travaille : il ecrit le lock, ou seulement un autre fichier.
    git(b, "clone", "-q", bare, "concurrent");
    const c = join(b, "concurrent");
    if (args.autre) {
      writeFileSync(join(c, "README"), "touche ailleurs\n");
      commitHere(c, "README");
    } else {
      writeFileSync(join(c, "lock.json"), lockAt(args.theirs!));
      commitHere(c, "lock.json");
    }
    git(c, "push", "-q", "origin", "HEAD:main");

    writeFileSync(join(w, "lock.json"), lockAt(args.ours));
    const out = spawnSync("bash", ["-c", step], {
      cwd: w,
      encoding: "utf8",
      env: { ...gitEnv, LOCK_PATH: "lock.json", MESSAGE: "chore(lock): etat du parc", GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "main" },
    });
    const pushed = git(bare, "show", "main:lock.json");
    const result = {
      status: out.status,
      retenu: (/"generatedAt": "([^"]+)"/.exec(pushed) ?? [])[1] ?? null,
      // Le commit concurrent doit rester dans l'historique : l'arbitrage porte
      // sur le lock, il ne defait pas ce que l'autre passage a pousse.
      concurrentGarde: git(bare, "log", "--format=%H", "main").trim().split("\n").length >= 2,
      sortie: `${out.stdout}${out.stderr}`,
    };
    rmSync(b, { recursive: true, force: true });
    return result;
  };

  const plusRecent = commitLock({ theirs: "2026-10-30T13:00:00.000Z", ours: "2026-10-30T13:06:46.000Z" });
  check(
    "sur ecriture concurrente, le releve le plus recent est pousse",
    [plusRecent.status, plusRecent.retenu, plusRecent.concurrentGarde],
    [0, "2026-10-30T13:06:46.000Z", true],
  );
  // Le distant plus recent n'est pas ecrase : son releve a vu un etat plus
  // tardif, et la reconciliation suivante relevera ce que celui-ci perd.
  const plusAncien = commitLock({ theirs: "2026-10-30T13:06:46.000Z", ours: "2026-10-30T13:00:00.000Z" });
  check(
    "un releve plus ancien que le distant est abandonne, sans echouer",
    [plusAncien.status, plusAncien.retenu, /::warning::lock ecrit en meme temps/.test(plusAncien.sortie)],
    [0, "2026-10-30T13:06:46.000Z", true],
  );
  // Le simple retard, lui, se rejoue comme avant : rien a arbitrer.
  const retard = commitLock({ autre: true, ours: "2026-10-30T13:06:46.000Z" });
  check(
    "un distant qui a bouge ailleurs est simplement rejoue par-dessus",
    [retard.status, retard.retenu, /lock pousse/.test(retard.sortie)],
    [0, "2026-10-30T13:06:46.000Z", true],
  );

  rmSync(dir, { recursive: true, force: true });
}

console.log("\nPresets Renovate");

// Renovate relit le manifeste et la documentation par les expressions des
// presets, sans rien signaler quand elles ne trouvent rien. Les tests les
// rejouent : `recursive` applique chaque expression aux correspondances de la
// precedente et cumule les groupes nommes, que les templates peuvent citer.
type CustomManager = { managerFilePatterns?: string[]; matchStrings?: string[]; matchStringsStrategy?: string; depTypeTemplate?: string };
type PackageRule = Record<string, unknown>;
type Preset = {
  extends?: string[];
  customManagers?: CustomManager[];
  packageRules?: PackageRule[];
  minimumReleaseAge?: string | null;
};
const PRESETS_DIR = join(import.meta.dirname, "..", "renovate");
const preset = (name: string) => JSON.parse(readFileSync(join(PRESETS_DIR, `${name}.json`), "utf8")) as Preset;
// Comme Renovate : une reference relative `./x(a,b)` est remplacee sur place
// par les regles de x, ses {{argN}} substitues, avant les regles du preset qui
// l'etend. Un preset integre a Renovate n'est pas rejoue : seuls ceux de
// IGNORED_PRESETS, qui ne touchent a aucune cle lue ici, sont admis.
const IGNORED_PRESETS = new Set(["helpers:pinGitHubActionDigests"]);
function rulesOf(name: string, args: string[] = []): PackageRule[] {
  const text = readFileSync(join(PRESETS_DIR, `${name}.json`), "utf8").replace(/\{\{arg(\d+)\}\}/g, (_, i: string) => args[Number(i)] ?? "");
  const config = JSON.parse(text) as Preset;
  const extended = (config.extends ?? []).flatMap((ref) => {
    if (IGNORED_PRESETS.has(ref)) return [];
    const m = /^\.\/([\w-]+)(?:\((.*)\))?$/.exec(ref);
    if (!m) throw new Error(`reference de preset non emulee : ${ref}`);
    return rulesOf(m[1], m[2] === undefined ? [] : m[2].split(",").map((a) => a.trim()));
  });
  return [...extended, ...(config.packageRules ?? [])];
}
// Comme le versioning regex de Renovate : un groupe major absent vaut 0, et une
// difference qui n'est ni de major ni de minor est un patch. Null quand les
// deux versions ne sont pas de la meme compatibilite, Renovate ne proposant
// alors rien.
function updateTypeUnder(versioning: string, from: string, to: string): string | null {
  const re = new RegExp(versioning.replace(/^regex:/, ""));
  const [a, b] = [re.exec(from)?.groups, re.exec(to)?.groups];
  if (!a || !b) throw new Error(`version hors du versioning : ${from} ou ${to}`);
  if (a.compatibility !== b.compatibility) return null;
  const n = (g: Record<string, string | undefined>, k: string) => Number(g[k] ?? 0);
  return n(a, "major") !== n(b, "major") ? "major" : n(a, "minor") !== n(b, "minor") ? "minor" : "patch";
}
const regexOf = (pattern: string) => new RegExp(pattern.replace(/^\/|\/$/g, ""));
function extract(manager: CustomManager | undefined, src: string): Record<string, string>[] {
  if (!manager) return [];
  const matches = (pattern: string, text: string) =>
    [...text.matchAll(new RegExp(pattern, "g"))].map((m) => ({
      text: m[0],
      groups: Object.fromEntries(Object.entries(m.groups ?? {}).filter(([, v]) => v !== undefined)) as Record<string, string>,
    }));
  const patterns = manager.matchStrings ?? [];
  const found =
    manager.matchStringsStrategy === "recursive"
      ? patterns.reduce(
          (layer, pattern) => layer.flatMap((f) => matches(pattern, f.text).map((m) => ({ text: m.text, groups: { ...f.groups, ...m.groups } }))),
          [{ text: src, groups: {} as Record<string, string> }],
        )
      : patterns.flatMap((pattern) => matches(pattern, src));
  const template = manager.depTypeTemplate;
  const render = (t: string, groups: Record<string, string>) =>
    t.replace(/\{\{#if (\w+)\}\}([^{]*)\{\{\/if\}\}/g, (_, k: string, body: string) => (groups[k] ? body : "")).replace(/\{\{\{(\w+)\}\}\}/g, (_, k: string) => groups[k] ?? "");
  return found.map(({ groups }) => (template ? { ...groups, depType: render(template, groups) } : groups));
}
// Les packageRules s'appliquent dans l'ordre et la derniere qui correspond
// l'emporte. Un critere que cette emulation ne connait pas la ferait mentir.
const MATCHERS: Record<string, string> = {
  matchManagers: "manager",
  matchPackageNames: "packageName",
  matchDatasources: "datasource",
  matchUpdateTypes: "updateType",
  matchDepTypes: "depType",
};
function ruleValue(rules: readonly PackageRule[], dep: Record<string, string>, key: string): unknown {
  let value: unknown;
  for (const rule of rules) {
    const unknown = Object.keys(rule).filter((k) => k.startsWith("match") && !(k in MATCHERS));
    if (unknown.length) throw new Error(`critere de packageRule non emule : ${unknown.join(", ")}`);
    const fits = Object.entries(MATCHERS).every(([k, field]) => {
      const patterns = rule[k] as string[] | undefined;
      return !patterns || patterns.some((p) => (p.startsWith("/") ? regexOf(p).test(dep[field]) : p === dep[field]));
    });
    if (fits && key in rule) value = rule[key];
  }
  return value;
}
const TOOL_PRESETS = TOOLS.flatMap((t) => (t.renovatePreset ? [t.renovatePreset] : []));
const RULES = ["base", ...TOOL_PRESETS, "watcher"].flatMap((name) => rulesOf(name));
const TOOL_VERSIONS = preset("base").customManagers?.find((m) => m.depTypeTemplate?.startsWith("outil "));
const SOURCES = preset("base").customManagers?.find((m) => m.depTypeTemplate?.startsWith("source"));
const CITED_VERSIONS = preset("watcher").customManagers?.find((m) => m.depTypeTemplate === "documentation");
{
  const src = readFileSync(join(FIXTURES, "manifest.yaml"), "utf8");
  const block = "  policy:\n    minor: auto\n    major: pr\n";
  const running = (manifest: string) => extract(TOOL_VERSIONS, manifest).filter((g) => !g.paused);
  const depTypes = (manifest: string) => [running(manifest).length, [...new Set(running(manifest).map((g) => g.depType))]];
  check("Renovate porte la politique du manifeste dans le depType de chaque version d'outil", depTypes(src), [3, ["outil minor=auto major=pr"]]);
  check(
    "la politique se relit dans n'importe quel ordre, quotee et commentee",
    depTypes(src.replace(block, "  policy: # relue par Renovate\n    # montees fonctionnelles\n    major: \"auto\"  # a surveiller\n\n    minor: 'pr'\n")),
    [3, ["outil minor=pr major=auto"]],
  );
  check("sans politique, les versions restent suivies et le depType le dit", depTypes(src.replace(block, "")), [3, ["outil minor= major="]]);
  check(
    "la politique se relit aussi en fins de ligne CRLF",
    [depTypes(src.replace(/\n/g, "\r\n")), policyReadByRenovate(src.replace(/\n/g, "\r\n"))],
    [[3, ["outil minor=auto major=pr"]], { minor: "auto", major: "pr" }],
  );
  check(
    "database.major n'est pas pris pour la politique",
    depTypes(src.replace("    major: pr\n", "").replace("      version: 16.15.0-1\n", "      version: 16.15.0-1\n      major: allowed\n")),
    [3, ["outil minor=auto major="]],
  );
  check(
    "une politique en style flow n'est pas relue, --validate le signale",
    [depTypes(src.replace(block, "  policy: { minor: pr, major: auto }\n")), policyReadByRenovate(src.replace(block, "  policy: { minor: pr, major: auto }\n"))],
    [[3, ["outil minor= major="]], { minor: undefined, major: undefined }],
  );

  // Une app en pause n'est jamais ecrite : une montee fusionnee seule
  // reecrirait son manifeste sans rien deployer.
  const pausedOf = (manager: typeof TOOL_VERSIONS, manifest: string) =>
    extract(manager, manifest).map((g) => [g.depName, g.depType, ruleValue(RULES, { ...g, manager: "custom.regex" }, "enabled") ?? true]);
  check(
    "Renovate releve paused dans le bloc de chaque app et n'y propose rien",
    [pausedOf(TOOL_VERSIONS, src), pausedOf(SOURCES, src)],
    [
      [
        ["alpha-metabase", "outil minor=auto major=pr", true],
        ["beta-metabase", "outil minor=auto major=pr en pause", false],
        ["gamma-metabase", "outil minor=auto major=pr", true],
        ["delta-metabase", "outil minor=auto major=pr", true],
      ],
      [
        ["alpha-metabase", "source", true],
        ["beta-metabase", "source en pause", false],
        ["gamma-metabase", "source", true],
        ["delta-metabase", "source", true],
      ],
    ],
  );
  const pausedLast = src.replace("    paused: true\n", "").replace(/(\n {2}- app: gamma-metabase\n)/, "    paused: true # en fin de bloc\n$1");
  check(
    "paused se lit ou qu'il soit dans le bloc, sans deborder sur l'app suivante",
    [pausedOf(TOOL_VERSIONS, pausedLast).map(([n, , e]) => [n, e]), pausedOf(SOURCES, pausedLast.replace(/\n/g, "\r\n")).map(([n, , e]) => [n, e])],
    [
      [["alpha-metabase", true], ["beta-metabase", false], ["gamma-metabase", true], ["delta-metabase", true]],
      [["alpha-metabase", true], ["beta-metabase", false], ["gamma-metabase", true], ["delta-metabase", true]],
    ],
  );
  check(
    "paused: false et un commentaire qui cite paused ne mettent pas en pause",
    pausedOf(TOOL_VERSIONS, src.replace("    paused: true\n", "    paused: false # paused: true plus tard\n")).map(([n, , e]) => [n, e]),
    [["alpha-metabase", true], ["beta-metabase", true], ["gamma-metabase", true], ["delta-metabase", true]],
  );
  const noAnnotation = src.replace(/(- app: alpha-metabase[\s\S]*?)      # renovate: datasource=\S+ depName=metabase\/metabase\n/, "$1");
  check(
    "une version sans annotation n'emprunte pas celle de l'app suivante",
    extract(TOOL_VERSIONS, noAnnotation).map((g) => g.depName),
    ["beta-metabase", "gamma-metabase", "delta-metabase"],
  );

  // Trois pas reels : correctif de quatrieme chiffre, correctif de troisieme,
  // montee de ligne. Leur type vient du versioning du preset, comme chez
  // Renovate, et non d'une hypothese du test.
  const METABASE_STEPS = [
    ["v0.64.4.3", "v0.64.4.4"],
    ["v0.64.3.1", "v0.64.4"],
    ["v0.64.4.4", "v0.65.0"],
  ];
  const metabaseVersioning = ruleValue(RULES, { manager: "custom.regex", packageName: "metabase/metabase" }, "versioning") as string;
  check(
    "le versioning de Metabase fait des deux derniers chiffres un correctif, du deuxieme une montee, de l'edition rien",
    [...METABASE_STEPS, ["v0.64.4", "v1.64.4"]].map(([from, to]) => updateTypeUnder(metabaseVersioning, from, to)),
    ["patch", "patch", "minor", null],
  );
  const metabaseVia = (policy: string, datasource: string) =>
    METABASE_STEPS.map(([from, to]) =>
      ruleValue(
        RULES,
        { manager: "custom.regex", packageName: "metabase/metabase", datasource, depType: `outil ${policy}`, updateType: updateTypeUnder(metabaseVersioning, from, to)! },
        "automerge",
      ),
    );
  const metabase = (policy: string) => metabaseVia(policy, "github-tags");
  check(
    "la politique decide de l'automerge des versions de Metabase, correctifs seuls par defaut",
    ["minor= major=", "minor=auto major=pr", "minor=pr major=pr", "minor=auto major=auto", "minor=pr major=auto"].map((p) => [p, metabase(p)]),
    [
      ["minor= major=", [true, true, false]],
      ["minor=auto major=pr", [true, true, false]],
      ["minor=pr major=pr", [false, false, false]],
      ["minor=auto major=auto", [true, true, true]],
      ["minor=pr major=auto", [false, false, true]],
    ],
  );

  // Les regles de Metabase ne filtrent plus la datasource : un parc dont le
  // manifeste porte encore `github-releases` garde sa politique apres la bascule.
  check(
    "la politique de Metabase ne depend pas de la source des versions",
    ["github-tags", "github-releases"].map((d) => metabaseVia("minor=auto major=pr", d)),
    [
      [true, true, false],
      [true, true, false],
    ],
  );

  const ruleFor = (packageName: string, updateType: string, key: string, policy = "minor= major=") =>
    ruleValue(RULES, { manager: "custom.regex", packageName, datasource: "github-tags", depType: `outil ${policy}`, updateType }, key);
  // Renovate lit separateMinorPatch avant de connaitre le type de la mise a
  // jour : une regle qui filtre matchUpdateTypes ne le pose jamais.
  const beforeLookup = (packageName: string, key: string, depType = "outil minor= major=") =>
    ruleValue(RULES, { manager: "custom.regex", packageName, datasource: "github-tags", depType }, key);
  check(
    "correctifs et montees de Metabase restent groupes comme avant, dans des branches separees",
    [ruleFor("metabase/metabase", "patch", "groupName"), ruleFor("metabase/metabase", "minor", "groupName"), beforeLookup("metabase/metabase", "separateMinorPatch")],
    ["correctifs outils", "montee fonctionnelle des outils", true],
  );
  // Une rupture change le contrat de l'outil : major=auto ne la vise pas. La
  // politique est instanciee pour un outil dont le versioning a des ruptures,
  // ce que celui de Metabase n'a pas.
  const semverTool = (updateType: string, policy: string) =>
    ruleValue(
      rulesOf("politique", ["exemple/outil"]),
      { manager: "custom.regex", packageName: "exemple/outil", datasource: "github-tags", depType: `outil ${policy}`, updateType },
      "automerge",
    );
  check(
    "sous major=auto, une montee est fusionnee seule, une rupture jamais",
    ["patch", "minor", "major"].map((u) => semverTool(u, "minor=auto major=auto")),
    [true, true, false],
  );
  // La politique ne vaut que pour un versioning verifie : sous le semver par
  // defaut, une minor d'un outil sans preset est une montee, et une regle
  // generique mal posee la fusionnerait seule.
  const presetless = TOOLS.find((t) => !t.renovatePreset)!.upstream.repo;
  check(
    "un outil sans preset n'est jamais fusionne seul, quelle que soit la politique",
    ["minor= major=", "minor=auto major=auto"].flatMap((p) => ["patch", "minor", "major"].map((u) => ruleFor(presetless, u, "automerge", p))),
    Array(6).fill(undefined),
  );
  // La politique entiere ne vise que le depot de l'outil : etendue au reste, elle
  // scinderait aussi les branches d'un outil sans preset et des versions de
  // scalingo-watcher citees par la documentation.
  check(
    "correctifs et montees ne sont separes que pour un outil qui a son preset",
    [
      beforeLookup(presetless, "separateMinorPatch"),
      beforeLookup("incubateur-ademe/scalingo-watcher", "separateMinorPatch", "documentation"),
      rulesOf("politique", ["exemple/outil"]).every((r) => JSON.stringify(r.matchPackageNames) === JSON.stringify(["exemple/outil"])),
    ],
    [undefined, undefined, true],
  );

  // Le preset d'un outil est le pendant Renovate de son module : il etend la
  // politique avec le depot que le module declare, et ne vise que lui.
  const moduleGaps = TOOLS.filter((t) => t.renovatePreset).flatMap((t) => {
    const name = t.renovatePreset!;
    if (!existsSync(join(PRESETS_DIR, `${name}.json`))) return [`${t.env} : renovate/${name}.json absent`];
    const own = preset(name);
    const gaps: string[] = [];
    if (JSON.stringify(own.extends) !== JSON.stringify([`./politique(${t.upstream.repo})`])) gaps.push(`${name} : extends ${JSON.stringify(own.extends)}`);
    for (const rule of own.packageRules ?? []) {
      if (JSON.stringify(rule.matchPackageNames) !== JSON.stringify([t.upstream.repo])) gaps.push(`${name} : regle hors de ${t.upstream.repo}`);
      if (rule.automerge !== undefined) gaps.push(`${name} : automerge pose hors de la politique`);
    }
    return gaps;
  });
  const orphans = readdirSync(PRESETS_DIR)
    .map((f) => f.replace(/\.json$/, ""))
    .filter((n) => !["base", "watcher", "politique"].includes(n) && !TOOL_PRESETS.includes(n));
  check("chaque preset d'outil etend la politique avec le depot de son module, et chaque preset a son module", [moduleGaps, orphans], [[], []]);

  const watcher = (manager: string, datasource: string, depType: string) =>
    ["minor", "major"].map((updateType) =>
      ["automerge", "groupName"].map((key) =>
        ruleValue(RULES, { manager, packageName: "incubateur-ademe/scalingo-watcher", datasource, depType, updateType }, key),
      ),
    );
  check(
    "une version de scalingo-watcher arrive dans la PR de l'outil, jamais fusionnee seule",
    [watcher("github-actions", "github-tags", "action"), watcher("renovate-config", "github-tags", ""), watcher("custom.regex", "github-tags", "documentation")],
    Array(3).fill(Array(2).fill([false, "scalingo-watcher"])),
  );
  // La regle du preset watcher doit poser null et non s'absenter : absente, la
  // valeur globale de base s'appliquerait, et un parc attendrait cinq jours
  // avant de se voir proposer la release. Le delai effectif est calcule ici,
  // check confondant null et undefined.
  const releaseAge = (manager: string, packageName: string, depType: string) => {
    const dep = { manager, packageName, datasource: "github-tags", depType, updateType: "minor" };
    const fromRules = ruleValue(RULES, dep, "minimumReleaseAge");
    return fromRules === undefined ? preset("base").minimumReleaseAge : fromRules;
  };
  check(
    "une release de scalingo-watcher est proposee sans decantation, Metabase garde celle de base",
    [
      releaseAge("github-actions", "incubateur-ademe/scalingo-watcher", "action"),
      releaseAge("renovate-config", "incubateur-ademe/scalingo-watcher", ""),
      releaseAge("custom.regex", "incubateur-ademe/scalingo-watcher", "documentation"),
      releaseAge("custom.regex", "metabase/metabase", "outil minor= major="),
    ],
    [null, null, null, "5 days"],
  );
  check(
    "Renovate suit les versions de l'outil citees hors des workflows et des presets",
    [
      "git clone --depth 1 --branch v1.2.3 https://github.com/incubateur-ademe/scalingo-watcher .scalingo-watcher",
      "  dans [fgp.md](https://github.com/incubateur-ademe/scalingo-watcher/blob/v1.2.3/fgp.md).",
      "# yaml-language-server: $schema=https://raw.githubusercontent.com/incubateur-ademe/scalingo-watcher/v1.2.3/schema/manifest.schema.json",
    ].map((line) => extract(CITED_VERSIONS, line).map((g) => g.currentValue)),
    [["v1.2.3"], ["v1.2.3"], ["v1.2.3"]],
  );
  check(
    "dans la documentation et le manifeste, pas ailleurs",
    ["README.md", "docs/installation.md", "manifest.yaml", "lock.json"].map((f) => (CITED_VERSIONS?.managerFilePatterns ?? []).some((p) => regexOf(p).test(f))),
    [true, true, true, false],
  );
}

console.log("\nActions de l'outil");

// Une action distante est chargee a la mise en place du job : une cle refusee
// la fait echouer avant le moindre pas, chez chaque parc qui monte de version.
{
  const ACTIONS_DIR = join(import.meta.dirname, "..", "actions");
  const STEP_KEYS = new Set(["name", "id", "if", "run", "shell", "uses", "with", "env", "working-directory", "continue-on-error"]);
  type Input = { description?: string; required?: boolean; default?: unknown } | null;
  type Manifest = { name?: string; description?: string; inputs?: Record<string, Input>; runs?: { using?: string; steps?: Record<string, unknown>[] } };
  const problems: string[] = [];
  const names = readdirSync(ACTIONS_DIR).filter((d) => existsSync(join(ACTIONS_DIR, d, "action.yml")));
  for (const name of names) {
    const m = parse(readFileSync(join(ACTIONS_DIR, name, "action.yml"), "utf8")) as Manifest;
    if (!m.name || !m.description) problems.push(`${name} : name et description`);
    if (m.runs?.using !== "composite") problems.push(`${name} : runs.using vaut ${m.runs?.using}`);
    // required marque ce que l'appelant doit ecrire, controle par src/callers.ts :
    // un defaut le contredirait, et un facultatif sans defaut arriverait vide.
    for (const [key, input] of Object.entries(m.inputs ?? {})) {
      if (!input?.description) problems.push(`${name}.${key} : sans description`);
      if (input?.required && input.default !== undefined) problems.push(`${name}.${key} : required avec un defaut`);
      if (!input?.required && input?.default === undefined) problems.push(`${name}.${key} : facultatif sans defaut`);
    }
    const steps = m.runs?.steps ?? [];
    const copied = steps.findIndex((s) => typeof s.run === "string" && s.run.includes("copy-tool.sh"));
    steps.forEach((step, i) => {
      const where = `${name}, pas ${i + 1}`;
      for (const key of Object.keys(step).filter((k) => !STEP_KEYS.has(k))) problems.push(`${where} : cle ${key} refusee dans une composite`);
      if ("run" in step && !("shell" in step)) problems.push(`${where} : run sans shell`);
      // GitHub remplace l'expression dans le script avant que bash ne le lise,
      // commentaires compris : une valeur d'input y deviendrait du code.
      if (typeof step.run === "string" && step.run.includes("${{")) problems.push(where + " : expression ${{ }} dans le script, a passer par env");
      const cond = typeof step.if === "string" ? step.if : "";
      if (/!\s*inputs\./.test(cond)) problems.push(`${where} : !inputs.x vaut toujours faux, un input etant une chaine`);
      const uses = typeof step.uses === "string" ? step.uses : "";
      if (uses.startsWith("./")) {
        const target = /^\.\/\.scalingo-watcher\/(actions\/[\w-]+)$/.exec(uses)?.[1];
        if (!target || !existsSync(join(ACTIONS_DIR, "..", target, "action.yml"))) problems.push(`${where} : ${uses} ne designe aucune action de l'outil`);
        if (copied < 0 || copied > i) problems.push(`${where} : ${uses} avant la copie de l'outil dans le workspace`);
        // Apres un echec de la copie, le chemin local n'existe pas : le pas
        // ajouterait sa propre erreur a celle qui compte.
        if (/always\(\)/.test(cond) && !/steps\.outil\.outcome == 'success'/.test(cond)) {
          problems.push(`${where} : always() sans condition sur la copie de l'outil`);
        }
      } else if (uses && !/@[0-9a-f]{40}$/.test(uses)) {
        problems.push(`${where} : ${uses} non epinglee par sha`);
      }
    });
  }
  check("les actions publiques sont presentes", ["apply", "propose-db", "propose-security", "reconcile", "validate"].filter((n) => !names.includes(n)), []);
  check("chaque action respecte les regles d'une composite distante", problems, []);
  check("plus aucun workflow reutilisable dans l'outil", readdirSync(join(ACTIONS_DIR, "..", ".github", "workflows")).filter((f) => /workflow_call/.test(readFileSync(join(ACTIONS_DIR, "..", ".github", "workflows", f), "utf8"))), []);
}

console.log("\nControle des appels de l'outil par un parc");

// L'appelant porte desormais le verrou et les secrets : l'action validate
// controle ses workflows, et ce controle doit refuser chaque oubli.
{
  const PIN = `incubateur-ademe/scalingo-watcher/actions/reconcile@${"a".repeat(40)}`;
  const inputs: ActionInputs = { "dry-run": { required: true }, "fgp-key": { required: true }, "manifest-path": { required: false } };
  const at: InputsAt = (name) => (["reconcile", "apply", "validate", "propose-db"].includes(name) ? inputs : null);
  const lock = { group: LOCK_GROUP, "cancel-in-progress": false, queue: "max" };
  const withs = { "dry-run": "false", "fgp-key": "${{ secrets.FGP_KEY }}" };
  type Shape = { top?: unknown; concurrency?: unknown; uses?: string; with?: Record<string, string> };
  const run = (shape: Shape) => {
    const job: Record<string, unknown> = { "runs-on": "ubuntu-latest", steps: [{ uses: shape.uses ?? PIN, with: shape.with ?? withs }] };
    if (shape.concurrency !== undefined) job.concurrency = shape.concurrency;
    const workflow: Record<string, unknown> = { on: "workflow_dispatch", jobs: { converger: job } };
    if (shape.top !== undefined) workflow.concurrency = shape.top;
    const { calls, errors, retired } = checkCallers([{ file: "parc.yml", text: stringify(workflow) }], at);
    return { calls: calls.length, errors, retired };
  };
  const errorsOf = (shape: Shape, ...needles: string[]) => {
    const { errors } = run(shape);
    return needles.length === errors.length && needles.every((n, i) => errors[i].includes(n));
  };

  check("un appel conforme passe", run({ concurrency: lock }), { calls: 1, errors: [], retired: [] });
  check("le groupe peut etre pose au niveau du workflow", run({ top: lock }).errors, []);
  check("une convergence sans le groupe est refusee", errorsOf({}, "hors du groupe"), true);
  check("une convergence sans queue: max est refusee", errorsOf({ concurrency: { group: LOCK_GROUP, "cancel-in-progress": false } }, "queue: max"), true);
  check("le groupe ecrit en chaine est refuse, il ne porte pas queue: max", errorsOf({ concurrency: LOCK_GROUP }, "queue: max"), true);
  check(
    "queue: max posee sur un autre groupe ne vaut pas pour le verrou",
    errorsOf({ top: { group: "autre", queue: "max" }, concurrency: { group: LOCK_GROUP, "cancel-in-progress": false } }, "queue: max"),
    true,
  );
  check("un groupe calcule par une expression est refuse", errorsOf({ concurrency: { group: "${{ github.workflow }}" } }, "hors du groupe"), true);
  check("le groupe aux deux niveaux est refuse (interblocage)", errorsOf({ top: lock, concurrency: lock }, "interblocage"), true);
  check("cancel-in-progress vrai est refuse", errorsOf({ concurrency: { ...lock, "cancel-in-progress": true } }, "cancel-in-progress"), true);
  check(
    "cancel-in-progress par expression est refuse",
    errorsOf({ concurrency: { ...lock, "cancel-in-progress": "${{ github.event_name == 'push' }}" } }, "cancel-in-progress"),
    true,
  );
  check(
    "un autre groupe annulable au niveau du workflow est refuse, il annulerait le job sous verrou",
    errorsOf({ top: { group: "${{ github.workflow }}-${{ github.ref }}", "cancel-in-progress": true }, concurrency: lock }, "cancel-in-progress"),
    true,
  );
  check(
    "un autre groupe annulable au niveau du job est refuse quand le verrou est au niveau du workflow",
    errorsOf({ top: lock, concurrency: { group: "autre", "cancel-in-progress": true } }, "cancel-in-progress"),
    true,
  );
  const proposal = PIN.replace("reconcile", "propose-db");
  check("une proposition sans groupe est refusee", errorsOf({ uses: proposal }, "sans groupe de concurrence"), true);
  check("une proposition sous son propre groupe passe", run({ uses: proposal, concurrency: { group: "scalingo-watcher-propose-db" } }).errors, []);
  check("une proposition sous le verrou de la convergence est refusee", errorsOf({ uses: proposal, concurrency: lock }, "sous le verrou"), true);
  check(
    "une proposition avec le meme groupe aux deux niveaux est refusee",
    errorsOf({ uses: proposal, top: "scalingo-watcher-propose-db", concurrency: "scalingo-watcher-propose-db" }, "interblocage"),
    true,
  );
  check(
    "des appels epingles a des versions differentes sont signales",
    [misalignedRefs([{ file: "a", job: "a", action: "a", ref: "x" }, { file: "b", job: "b", action: "b", ref: "y" }])?.includes("x, y"), misalignedRefs([])],
    [true, null],
  );
  check(
    "un input mal orthographie est refuse, et l'input attendu signale",
    errorsOf({ concurrency: lock, with: { dryrun: "true", "fgp-key": "" } }, "pas d'input dryrun", "attend l'input dry-run"),
    true,
  );
  check("un secret non passe est signale", errorsOf({ concurrency: lock, with: { "dry-run": "true" } }, "attend l'input fgp-key"), true);
  check("une action inexistante est signalee", errorsOf({ uses: PIN.replace("reconcile", "reconcilier") }, "n'existe pas"), true);
  check("une action qui ne converge pas n'exige pas le groupe", run({ uses: PIN.replace("reconcile", "validate") }).errors, []);
  check(
    "un appel de workflow reutilisable est annonce comme retire, pas comme erreur de version",
    (() => {
      const text = stringify({ jobs: { r: { uses: `incubateur-ademe/scalingo-watcher/.github/workflows/reconcile.yml@${"b".repeat(40)}` } } });
      const { errors, retired } = checkCallers([{ file: "parc.yml", text }], at);
      return [errors.length, retired.length, retired[0]?.includes("actions/reconcile")];
    })(),
    [0, 1, true],
  );
  check("une action d'un autre depot est ignoree", run({ uses: "exemple/autre/actions/reconcile@v1" }).calls, 0);
}

console.log("\nStarter : appelants, versions citees, managers");

// Un secret que l'appelant ne passe pas arrive vide : FGP_KEY non mappe faisait
// tourner le parc sans acces, en vert. Le starter vit dans son propre depot,
// tenu a jour par Renovate : la CI le recupere dans STARTER_DIR. Chaque appel
// est confronte a la version qu'il epingle : workflow reutilisable jusqu'a la
// v1, action ensuite. Ce que la version en cours ajoute ou retire n'est
// qu'annonce : le starter ne pourra la suivre qu'une fois cette version publiee.
{
  const ROOT_DIR = join(import.meta.dirname, "..");
  const starter = process.env.STARTER_DIR ?? join(ROOT_DIR, ".starter");
  const callersDir = join(starter, ".github", "workflows");
  type Workflow = { on?: { workflow_call?: { secrets?: Record<string, unknown> } }; jobs: Record<string, { uses?: string; secrets?: unknown }> };
  const show = (ref: string, path: string) =>
    execFileSync("git", ["show", `${ref}:${path}`], { cwd: ROOT_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const declaredAt = (ref: string, name: string) =>
    Object.keys((parse(show(ref, `.github/workflows/${name}`)) as Workflow).on?.workflow_call?.secrets ?? {});
  // Sans `rev`, chaque action est lue a la version que son appel epingle.
  const inputsAt =
    (rev?: string): InputsAt =>
    (name, ref) => {
      try {
        return (parse(show(rev ?? ref, `actions/${name}/action.yml`)) as { inputs?: ActionInputs } | null)?.inputs ?? {};
      } catch {
        return null;
      }
    };
  if (!existsSync(callersDir)) {
    if (process.env.CI) check("le starter est recupere pour controler ses appelants", callersDir, "present");
    else console.log(`  (starter absent de ${callersDir} : cloner incubateur-ademe/scalingo-parc-template dans .starter pour ce controle)`);
  } else {
    const gaps: string[] = [];
    const upcoming: string[] = [];
    let callers = 0;
    const files = readdirSync(callersDir)
      .filter((f) => f.endsWith(".yml"))
      .map((file) => ({ file, text: readFileSync(join(callersDir, file), "utf8") }));
    for (const { file, text } of files) {
      const caller = parse(text) as Workflow;
      for (const job of Object.values(caller.jobs)) {
        const m = /^incubateur-ademe\/scalingo-watcher\/\.github\/workflows\/([^@]+)@(\S+)$/.exec(job.uses ?? "");
        if (!m) continue;
        callers++;
        const [, name, ref] = m;
        const mapped = job.secrets === "inherit" ? null : job.secrets && typeof job.secrets === "object" ? Object.keys(job.secrets) : [];
        const missing = (secrets: string[]) => (mapped === null ? [] : secrets.filter((x) => !mapped.includes(x)));
        try {
          gaps.push(...missing(declaredAt(ref, name)).map((x) => `${file} (${ref.slice(0, 12)}) : ${x}`));
        } catch {
          gaps.push(`${file} : ${ref} introuvable dans ce depot, faire git fetch --tags`);
        }
      }
    }
    const pinned = checkCallers(files, inputsAt());
    const head = checkCallers(files, inputsAt("HEAD"), "HEAD");
    callers += pinned.calls.length;
    gaps.push(...pinned.errors);
    // Un starter deja passe aux actions est soumis aux regles que sa propre
    // validate lui imposerait : plus d'appel v1, une seule version de l'outil.
    if (pinned.calls.length > 0) {
      gaps.push(...pinned.retired);
      const misaligned = misalignedRefs(pinned.calls);
      if (misaligned) gaps.push(misaligned);
    }
    upcoming.push(...head.errors.filter((e) => !pinned.errors.includes(e)), ...(pinned.calls.length > 0 ? [] : head.retired));
    check("le starter appelle l'outil", callers >= 4, true);
    // Hors des appelants et de renovate.json, une version de l'outil n'avance
    // que par le manager de watcher.json : sans lui, le README faisait cloner
    // une version plus ancienne que celle de la CI du parc.
    const unfollowed = (readdirSync(starter, { recursive: true, encoding: "utf8" }) as string[])
      .filter((f) => !/^(\.git|\.github[/\\]workflows)([/\\]|$)/.test(f) && f !== "renovate.json" && statSync(join(starter, f)).isFile())
      .flatMap((f) => {
        const followed = (CITED_VERSIONS?.managerFilePatterns ?? []).some((p) => regexOf(p).test(f));
        return readFileSync(join(starter, f), "utf8")
          .split("\n")
          .flatMap((line, i) => {
            if (!line.includes("scalingo-watcher")) return [];
            const cited = line.match(/\bv\d+\.\d+\.\d+\b/g)?.length ?? 0;
            return cited > (followed ? extract(CITED_VERSIONS, line).length : 0) ? [`${f}:${i + 1}`] : [];
          });
      });
    check("chaque version de l'outil citee par le starter est suivie par Renovate", unfollowed, []);

    // Un manager recopie dans le starter pour devancer une release fait
    // extraire chaque version deux fois une fois le preset monte a cette
    // release : il doit partir dans la PR de montee.
    const starterConfig = join(starter, "renovate.json");
    if (existsSync(starterConfig)) {
      const config = JSON.parse(readFileSync(starterConfig, "utf8")) as { extends?: string[]; customManagers?: CustomManager[] };
      const local = (config.customManagers ?? []).flatMap((m) => m.matchStrings ?? []);
      const watcherRef = (config.extends ?? []).map((e) => /^github>incubateur-ademe\/scalingo-watcher\/\/renovate\/watcher#(\S+)$/.exec(e)?.[1]).find(Boolean);
      const carriedAt = (ref: string) => {
        const src = execFileSync("git", ["show", `${ref}:renovate/watcher.json`], { cwd: ROOT_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        const carried = new Set(((JSON.parse(src) as { customManagers?: CustomManager[] }).customManagers ?? []).flatMap((m) => m.matchStrings ?? []));
        return local.filter((s) => carried.has(s));
      };
      let doubled: string[];
      try {
        doubled = watcherRef ? carriedAt(watcherRef).map((s) => `renovate.json (watcher#${watcherRef}) : ${s}`) : [];
      } catch {
        doubled = [`renovate.json : watcher#${watcherRef} introuvable dans ce depot, faire git fetch --tags`];
      }
      check("le starter ne recopie aucun manager deja porte par le preset watcher qu'il epingle", doubled, []);
      if (!doubled.length && carriedAt("HEAD").length) {
        console.log("::warning::manager recopie dans le renovate.json du starter : a retirer, avec sa packageRule, a la montee vers la prochaine release");
      }
    }
    check("chaque appel du starter est conforme a la version de l'outil qu'il epingle", gaps, []);
    for (const u of upcoming) console.log(`::warning::starter a adapter a la prochaine release : ${u}`);
  }
}

console.log("\nAmont declare par l'audit");

// Indexe par variable seule, l'amont de la derniere app ecrasait celui des
// autres apps qui lisent la meme variable.
{
  const declared = upstreamsDeclared([
    { app: "a", region: "osc-fr1", tool: { env: "APP_VERSION", upstream: { repo: "exemple/a" } } },
    { app: "b", region: "osc-fr1", tool: { env: "APP_VERSION", upstream: { repo: "exemple/b" } } },
  ]);
  check(
    "deux apps qui lisent la meme variable gardent chacune leur amont",
    [declared.get(upstreamKey("osc-fr1", "a", "APP_VERSION"))?.repo, declared.get(upstreamKey("osc-fr1", "b", "APP_VERSION"))?.repo],
    ["exemple/a", "exemple/b"],
  );
}

// Metabase et SonarQube publient des versions a quatre composants.
{
  const tags = ["v0.64.4.2", "v0.64.4.3", "64", "v1.64.4.9"].map((tag) => ({ tag, at: "2026-11-01T00:00:00Z" }));
  const { latestSameMajor, latestOverall } = resolveLatest(tags, [0, 64, 4, 2], 1);
  check(
    "l'audit compare le quatrieme composant et ignore un tag d'un seul nombre",
    [latestSameMajor?.raw, latestOverall?.raw],
    ["v0.64.4.3", "v1.64.4.9"],
  );
}

console.log("\nSchema du manifeste");

const schema = JSON.parse(readFileSync(join(import.meta.dirname, "..", "schema", "manifest.schema.json"), "utf8"));
const ajv = new Ajv2020({ allErrors: true, strict: false });
const validate = ajv.compile(schema);

// Chaque cas part d'un manifeste complet, valide en premier, plutot que d'un
// gabarit ecrit a la main : un gabarit invente derive du schema sans qu'on s'en
// apercoive, et le test se met alors a mesurer autre chose que ce qu'il annonce.
const fixtureSrc = readFileSync(join(FIXTURES, "manifest.yaml"), "utf8");
const fixture = parse(fixtureSrc) as { apps: Array<Record<string, unknown>> };
const template = () => JSON.parse(JSON.stringify(fixture)) as typeof fixture;

check("le manifeste de test est valide", validate(fixture), true);
check("les exemples du schema sont valides", (schema.examples as unknown[]).map((e) => validate(e)), [true]);

// Les identifiants du parc sont relus dans son manifeste, quand le depot en
// porte un. Les ecrire ici les publierait avec l'outil.
const ROOT = join(import.meta.dirname, "..");
type FleetEntry = { app?: string; source?: { repo?: string; sha?: string } };
const fleetFile = join(ROOT, "manifest.yaml");
const fleetIds = existsSync(fleetFile)
  ? ((parse(readFileSync(fleetFile, "utf8")) as { apps?: FleetEntry[] }).apps ?? [])
      .flatMap((a) => [a.app, a.source?.repo, a.source?.sha?.slice(0, 7)])
      .filter((id): id is string => Boolean(id))
  : [];
const TOOL_FILES = [
  "README.md",
  "FEATURES.md",
  "fgp.md",
  "publiccode.yml",
  "schema/**",
  "src/**",
  "test/**",
  "actions/**",
  "renovate/**",
  ".github/workflows/*.yml",
];
const leaks = globSync(TOOL_FILES, { cwd: ROOT })
  .filter((f) => !/(^|\/)parc-[^/]*\.yml$/.test(f) && statSync(join(ROOT, f)).isFile())
  .flatMap((f) => {
    const text = readFileSync(join(ROOT, f), "utf8");
    return fleetIds.filter((id) => text.includes(id)).map((id) => `${f} : ${id}`);
  });
check(
  "les fichiers de l'outil ne citent aucun identifiant du parc",
  [existsSync(fleetFile) === fleetIds.length > 0, [...new Set(leaks)].sort()],
  [true, []],
);

const branchOk = template();
(branchOk.apps[0].source as { branch: string }).branch = "feature/oauth2-proxy_v2";
check("une branche a slash, tiret, point et souligne est acceptee", validate(branchOk), true);
for (const bad of ["../../user", "a..b", "x?y=1", "x#y", "/x", "x/"]) {
  const badBranch = template();
  (badBranch.apps[0].source as { branch: string }).branch = bad;
  check(`la branche ${JSON.stringify(bad)}, qui sortirait du chemin d'API, est refusee`, validate(badBranch), false);
}

const otherRegion = template();
otherRegion.apps[0].region = "osc-th1";
check("une region hors des deux connues est acceptee", validate(otherRegion), true);

const badRegion = template();
badRegion.apps[0].region = "exemple.test/osc";
check("une region qui sortirait du nom d'hote est refusee", validate(badRegion), false);

const withDatabase = template();
withDatabase.apps[0].database = { version: "16.13.0-2" };
check("une version de base declaree est acceptee", validate(withDatabase), true);

const emptyDatabase = template();
emptyDatabase.apps[0].database = {};
check("une base sans version est refusee", validate(emptyDatabase), false);

const unknownDatabaseField = template();
unknownDatabaseField.apps[0].database = { version: "16.13.0-2", plan: "starter" };
check("un champ inconnu dans database est refuse", validate(unknownDatabaseField), false);

const majorAllowed = template();
majorAllowed.apps[0].database = { version: "16.15.0-2", major: "allowed" };
check("database.major accepte allowed", validate(majorAllowed), true);

const majorInvalid = template();
majorInvalid.apps[0].database = { version: "16.15.0-2", major: "oui" };
check("database.major refuse une valeur libre", validate(majorInvalid), false);

// Le gabarit ne declare aucune fenetre : le champ est facultatif, et c'est le
// moteur, non le schema, qui porte le defaut. Ajv ne compile pas `useDefaults`,
// donc le mot-cle `default` du schema n'est que de la documentation.
check("un manifeste sans fenetre de garde reste valide", validate(fixture), true);

const settleOff = template();
settleOff.apps[0].settle = { window: 0 };
check("une fenetre nulle est acceptee, elle retire l'attente", validate(settleOff), true);

const settleEmpty = template();
settleEmpty.apps[0].settle = {};
check("une fenetre sans duree est refusee", validate(settleEmpty), false);

// Une valeur donnee en millisecondes figerait la vague des heures sous le
// verrou que la reconciliation suivante attend.
const settleMs = template();
settleMs.apps[0].settle = { window: 180000 };
check("une duree donnee en millisecondes est refusee", validate(settleMs), false);

const settleUnknownField = template();
settleUnknownField.apps[0].settle = { window: 180, marker: "COMPLETE" };
check("un champ inconnu dans settle est refuse", validate(settleUnknownField), false);

const withUpstream = template();
(withUpstream.apps[0].tool as Record<string, unknown>).upstream = { repo: "exemple/outil", line: 2 };
check("tool.upstream est accepte", validate(withUpstream), true);

const upstreamWithoutRepo = template();
(upstreamWithoutRepo.apps[0].tool as Record<string, unknown>).upstream = { line: 1 };
check("tool.upstream sans depot est refuse", validate(upstreamWithoutRepo), false);

const upstreamUnknownField = template();
(upstreamUnknownField.apps[0].tool as Record<string, unknown>).upstream = { repo: "exemple/outil", datasource: "github-tags" };
check("un champ inconnu dans tool.upstream est refuse", validate(upstreamUnknownField), false);

console.log("\nAnciens noms de champs");

// La table du moteur est vide tant que rien n'a ete renomme : le mecanisme est
// exerce sur une table de test, qui renomme un champ d'app et un champ racine.
const RENAMES = [
  { from: "apps[].tool.variable", to: "apps[].tool.env" },
  { from: "defaults.sauvegarde", to: "defaults.backup" },
];
const legacy = () => {
  const m = template() as { defaults: Record<string, unknown>; apps: Array<Record<string, unknown>> };
  const tool = m.apps[0].tool as Record<string, unknown>;
  tool.variable = tool.env;
  delete tool.env;
  m.defaults.sauvegarde = m.defaults.backup;
  delete m.defaults.backup;
  return m;
};

check("aucun renommage n'est en vigueur a ce jour", RENAMED_FIELDS, []);
const renamed = legacy();
const aliasReport = resolveAliases(renamed, RENAMES);
check("un ancien nom est ramene au nom courant", [isDeepStrictEqual(renamed, fixture), validate(renamed)], [true, true]);
check("et il est signale, app par app", aliasReport, {
  warnings: [
    "apps[0] (alpha-metabase) : tool.variable est l'ancien nom de tool.env : toujours accepte, a renommer",
    "defaults.sauvegarde est l'ancien nom de defaults.backup : toujours accepte, a renommer",
  ],
  errors: [],
});
const redundant = legacy();
(redundant.apps[0].tool as Record<string, unknown>).env = "METABASE_VERSION";
check("les deux noms d'accord passent, avec l'avertissement", resolveAliases(redundant, RENAMES).errors, []);
const contradiction = legacy();
(contradiction.apps[0].tool as Record<string, unknown>).env = "GRAFANA_VERSION";
check(
  "les deux noms en desaccord sont refuses",
  resolveAliases(contradiction, RENAMES).errors,
  ["apps[0] (alpha-metabase) : tool.variable et tool.env se contredisent : retirer tool.variable, ancien nom de tool.env"],
);
check("sans table, le manifeste n'est pas touche", [resolveAliases(template()), template()], [{ warnings: [], errors: [] }, fixture]);

// Renovate, --validate et --propose-db relisent ces champs dans le texte brut,
// ou l'alias resolu n'existe pas.
const renameRejection = (rename: { from: string; to: string }) => {
  try {
    resolveAliases(template(), [rename]);
    return "accepte";
  } catch (e) {
    return (e as Error).message;
  }
};
check(
  "un champ lu dans le texte brut, ou son parent, ne se renomme pas",
  [
    renameRejection({ from: "apps[].origin", to: "apps[].source" }),
    renameRejection({ from: "apps[].tool.version", to: "apps[].tool.release" }),
    renameRejection({ from: "apps[].tool.variable", to: "apps[].tool.env" }),
  ],
  [
    "renommage apps[].origin -> apps[].source : apps[].source.branch est lu dans le texte du manifeste, ou un alias ne serait pas vu",
    "renommage apps[].tool.version -> apps[].tool.release : apps[].tool.version est lu dans le texte du manifeste, ou un alias ne serait pas vu",
    "accepte",
  ],
);

const aliasSandbox = mkdtempSync(join(tmpdir(), "scalingo-watcher-test-"));
try {
  const file = join(aliasSandbox, "manifest.yaml");
  writeFileSync(file, JSON.stringify(legacy()));
  const read = readManifest(file, RENAMES);
  check("le manifeste lu avec un ancien nom reste valide", [read.errors, read.warnings.length], [[], 2]);
  check("sans l'alias, le meme manifeste est refuse par le schema", readManifest(file).errors.length > 0, true);
} finally {
  rmSync(aliasSandbox, { recursive: true, force: true });
}
// --validate et le plan lisent le manifeste par le meme chemin, qui affiche
// les avertissements avant toute autre sortie.
check(
  "--validate et le plan passent par loadManifest",
  apply.indexOf("const manifest = loadManifest();") > 0 &&
    apply.indexOf("const manifest = loadManifest();") < apply.indexOf("if (OPT.validateOnly) {"),
  true,
);

console.log("\nOutils et depots amont");

check("Metabase a son module", upstreamOf({ env: "METABASE_VERSION" }), {
  repo: "metabase/metabase",
  line: 1,
  lifecycle: "metabase",
});
check("un outil sans module n'a pas d'amont", upstreamOf({ env: "NGINX_VERSION" }), null);
check(
  "le manifeste surcharge le module, en gardant sa ligne",
  upstreamOf({ env: "METABASE_VERSION", upstream: { repo: "exemple/metabase" } }),
  { repo: "exemple/metabase", line: 1, lifecycle: "metabase" },
);
check(
  "chaque module a sa variable, de la forme que le schema exige",
  TOOLS.map((t) => t.env).filter((env, i, all) => all.indexOf(env) !== i || !/^[A-Z][A-Z0-9_]*_VERSION$/.test(env)),
  [],
);
// Un depot complete par le manifeste n'apporte pas de nom chez la source de fin
// de vie : la veille se tait sur cet outil plutot que de deviner ce nom.
check(
  "un amont complete par le manifeste n'a pas de fin de vie",
  upstreamOf({ env: "NGINX_VERSION", upstream: { repo: "nginx/nginx" } }),
  { repo: "nginx/nginx", line: 1 },
);
check(
  "le manifeste peut nommer l'outil chez la source de fin de vie",
  upstreamOf({ env: "NGINX_VERSION", upstream: { repo: "nginx/nginx", lifecycle: "nginx" } }),
  { repo: "nginx/nginx", line: 1, lifecycle: "nginx" },
);
check(
  "le manifeste complete la table",
  upstreamOf({ env: "NGINX_VERSION", upstream: { repo: "nginx/nginx", line: 2 } }),
  { repo: "nginx/nginx", line: 2 },
);
// n8n nomme ses releases n8n@2.50.12, a cote de tags glissants qui ne sont
// pas des versions. Lus tels quels, aucun ne se lisait et l'outil n'avait
// jamais de retard calculable.
check("n8n a son module, avec le prefixe de ses releases", upstreamOf({ env: "N8N_VERSION" }), {
  repo: "n8n-io/n8n",
  line: 1,
  tagPrefix: "n8n@",
});
check(
  "le prefixe ne suit pas un depot declare par le manifeste",
  upstreamOf({ env: "N8N_VERSION", upstream: { repo: "exemple/n8n" } }),
  { repo: "exemple/n8n", line: 1 },
);
check(
  "une release prefixee donne sa version, un tag glissant aucune",
  ["n8n@2.50.12", "stable", "v2", "beta"].map((t) => versionOfTag({ tagPrefix: "n8n@" }, t)),
  ["2.50.12", null, null, null],
);
check("sans prefixe, le nom de la release est la version", versionOfTag({}, "v0.64.4.2"), "v0.64.4.2");
check("le nom vient du module", toolName("METABASE_VERSION"), "Metabase");
check("a defaut, de la variable", toolName("OPENSEARCH_DASHBOARDS_VERSION"), "Opensearch dashboards");
// Chez Metabase, v0 et v1 sont deux editions publiees en parallele : v1.52.2
// n'est pas une montee pour une instance en v0.63.
check("une version epinglee se compare aux failles", pinnedVersion("v0.63.16.7"), [0, 63, 16, 7]);
check("un alias .x ne se lit pas comme x.y.0", pinnedVersion("v0.63.x"), null);
check("un alias X majuscule non plus", pinnedVersion("v1.X"), null);
check("un alias * non plus", pinnedVersion("0.63.*"), null);
check("v0.63 et v1.52 sont sur deux lignes", compareLines([0, 63, 18], [1, 52, 2], 1) < 0, true);
check("v0.63 et v0.64 sont sur la meme ligne", compareLines([0, 63, 18], [0, 64, 0], 1), 0);
check("une ligne de deux composants separe 0.63 de 0.64", compareLines([0, 63, 18], [0, 64, 0], 2) < 0, true);

console.log("\nFin de vie de la ligne en service");

{
  const TODAY = Date.parse("2026-11-04T00:00:00Z");
  const inDays = (n: number) => new Date(TODAY + n * 86400000).toISOString().slice(0, 10);

  // Les lignes de Metabase au 2026-11-04, telles qu'endoflife.date les rend, et
  // une ligne 1.64 que la source ne porte pas : elle n'existe ici que pour
  // verifier qu'une edition ne se juge jamais contre l'autre.
  const LINES: Line[] = [
    { name: "0.65", isLts: false, isEol: false, eolFrom: "2027-01-01" },
    { name: "0.64", isLts: true, isEol: false, eolFrom: "2027-12-01" },
    { name: "0.63", isLts: false, isEol: true, eolFrom: "2026-11-01" },
    { name: "0.58", isLts: true, isEol: false, eolFrom: "2027-02-17" },
    { name: "1.64", isLts: true, isEol: false, eolFrom: "2027-12-01" },
  ];
  const judge = (version: string, lines = LINES, line = 1) => judgeLifecycle(lines, version, line, TODAY);

  check("la ligne en service est celle qui prefixe la version", judge("v0.63.18"), {
    cycle: "0.63",
    lts: false,
    eol: "2026-11-01",
    unreadableEol: null,
    days: -3,
    ended: true,
    nextLts: { cycle: "0.64", eol: "2027-12-01" },
  });
  // Le cas qui a motive cette veille : la 0.65 est plus recente, donc tentante,
  // mais elle quitte le support long et meurt onze mois avant la 0.64.
  check("une ligne hors support long qui meurt bientot est une echeance", judge("v0.65.3.1"), {
    cycle: "0.65",
    lts: false,
    eol: "2027-01-01",
    unreadableEol: null,
    days: 58,
    ended: false,
    nextLts: null,
  });
  check("la ligne en service est le dernier support long : rien a dire", judge("v0.64.5.1"), {
    cycle: "0.64",
    lts: true,
    eol: "2027-12-01",
    unreadableEol: null,
    days: 392,
    ended: false,
    nextLts: null,
  });
  check("et son echeance n'est pas encore atteinte", lifecycleDue(judge("v0.64.5.1")!), false);
  check("celle d'une ligne morte l'est", lifecycleDue(judge("v0.63.18")!), true);

  // Chez Metabase le premier chiffre designe l'edition. Sans le filtre de ligne,
  // la 1.64 de l'Enterprise passerait pour un support long plus recent que la
  // 0.64 de l'OSS, quand c'est un changement d'edition.
  check("une edition ne se juge jamais contre l'autre", judge("v1.64.2")?.nextLts, null);
  // Une version flottante se lirait 0.63.0 et tomberait dans la ligne 0.63
  // quelle que soit celle qui tourne.
  check("une version flottante ne tranche rien", judge("v0.63.x"), null);
  check("une version qu'aucune ligne ne porte non plus", judge("v0.50.1"), null);
  // Le rapprochement est numerique. Le danger est la ligne courte : en chaine,
  // "0.65.3" commence par "0.6", et cette ligne porterait une version qui n'est
  // pas la sienne. L'inverse, une version courte face a une ligne longue, ne
  // trompe aucune des deux lectures et ne protegeait donc rien.
  const COURTE: Line[] = [{ name: "0.6", isLts: true, isEol: false, eolFrom: "2028-01-01" }];
  check("une ligne courte ne porte pas une version d'une autre", judge("v0.65.3", COURTE), null);

  const DEAD_LTS: Line[] = [
    { name: "0.63", isLts: false, isEol: true, eolFrom: "2026-11-01" },
    { name: "0.64", isLts: true, isEol: true, eolFrom: "2026-10-01" },
  ];
  check("un support long deja mort n'est pas une issue", judge("v0.63.18", DEAD_LTS)?.nextLts, null);

  // C'est le travers meme que cette veille existe pour eviter, un cran plus
  // haut : un numero plus recent dont le support s'arrete plus tot.
  const LTS_PLUS_COURTE: Line[] = [
    { name: "0.58", isLts: true, isEol: false, eolFrom: "2027-12-01" },
    { name: "0.64", isLts: true, isEol: false, eolFrom: "2027-06-01" },
  ];
  check(
    "un support long qui meurt avant la ligne en service n'est pas une issue",
    judge("v0.58.38.2", LTS_PLUS_COURTE)?.nextLts,
    null,
  );
  // Entre deux candidates valables, la plus recente ; celle qui regresse est
  // ecartee avant le choix, et ne masque donc pas la bonne.
  const DEUX_LTS: Line[] = [
    { name: "0.58", isLts: true, isEol: false, eolFrom: "2027-12-01" },
    { name: "0.60", isLts: true, isEol: false, eolFrom: "2028-06-01" },
    { name: "0.64", isLts: true, isEol: false, eolFrom: "2027-06-01" },
  ];
  check(
    "la plus recente des candidates qui ne regressent pas",
    judge("v0.58.38.2", DEUX_LTS)?.nextLts,
    { cycle: "0.60", eol: "2028-06-01" },
  );

  // Elastic n'annonce aucune date de fin : une ligne sans date n'est pas une
  // ligne sans fin, mais il n'y a aucune echeance a annoncer.
  const NO_DATE: Line[] = [{ name: "9.5", isLts: false, isEol: false, eolFrom: null }];
  check("une ligne sans date annoncee ne porte pas d'echeance", judge("9.5.6", NO_DATE), {
    cycle: "9.5",
    lts: false,
    eol: null,
    unreadableEol: null,
    days: null,
    ended: false,
    nextLts: null,
  });
  check("et elle n'est pas due", lifecycleDue(judge("9.5.6", NO_DATE)!), false);
  // Une date hors forme rendrait NaN, et NaN <= seuil est faux : la ligne
  // passerait pour supportee sans que rien ne le dise. Elle se retient telle
  // quelle, sinon un changement de forme de la source serait indiscernable d'une
  // absence de date, et plus rien ne le signalerait.
  const ILLISIBLE: Line[] = [{ name: "9.5", isLts: false, isEol: false, eolFrom: "bientot" }];
  check(
    "une date illisible ne se lit pas comme une echeance lointaine",
    [judge("9.5.6", ILLISIBLE)?.eol, judge("9.5.6", ILLISIBLE)?.days, judge("9.5.6", ILLISIBLE)?.unreadableEol],
    [null, null, "bientot"],
  );
  // La version 0 de l'API ecrivait cette borne en booleen. Si la source y
  // revenait, c'est la seule chose qui le dirait.
  check(
    "une borne qui n'est pas une date du tout se retient aussi",
    judge("9.5.6", [{ name: "9.5", isLts: false, isEol: false, eolFrom: true as unknown as string }])?.unreadableEol,
    "true",
  );

  // Ces trois dates passent la forme `\d{4}-\d{2}-\d{2}` et ne designent aucun
  // jour. Les deux premieres rendaient NaN, soit le faux "supporte" exact que le
  // garde dit empecher ; la troisieme roulait au 3 mars, et comptait les jours
  // depuis une date que personne n'avait annoncee.
  for (const impossible of ["2026-13-01", "2026-11-32", "2026-02-31"]) {
    const v = judge("9.5.6", [{ name: "9.5", isLts: false, isEol: false, eolFrom: impossible }]);
    check(`${impossible} n'est pas une date et se retient telle quelle`, [v?.eol, v?.days, v?.unreadableEol], [
      null,
      null,
      impossible,
    ]);
  }

  const at = (day: string): Line[] => [{ name: "0.64", isLts: true, isEol: false, eolFrom: day }];
  check("le seuil est atteint le jour dit", lifecycleDue(judge("v0.64.5.1", at(inDays(EOL_WARNING_DAYS)))!), true);
  check("et pas la veille", lifecycleDue(judge("v0.64.5.1", at(inDays(EOL_WARNING_DAYS + 1)))!), false);
  // La borne vaut minuit UTC : une passe de l'apres-midi voyait 91 jours pleins
  // comme 90 et declenchait le seuil un jour trop tot. Le seuil ne doit pas
  // dependre de l'heure a laquelle la reconciliation tourne.
  {
    const APRES_MIDI = Date.parse("2026-11-04T14:00:00Z");
    const veille = at(new Date(APRES_MIDI + (EOL_WARNING_DAYS + 1) * 86400000).toISOString().slice(0, 10));
    const jour = at(new Date(APRES_MIDI + EOL_WARNING_DAYS * 86400000).toISOString().slice(0, 10));
    check(
      "l'heure du passage ne deplace pas le seuil",
      [
        judgeLifecycle(veille, "v0.64.5.1", 1, APRES_MIDI)?.days,
        lifecycleDue(judgeLifecycle(veille, "v0.64.5.1", 1, APRES_MIDI)!),
        lifecycleDue(judgeLifecycle(jour, "v0.64.5.1", 1, APRES_MIDI)!),
      ],
      [EOL_WARNING_DAYS + 1, false, true],
    );
  }

  // Une source qui publierait une ligne large et une ligne fine : c'est la plus
  // fine qui porte la version.
  const NESTED: Line[] = [
    { name: "0", isLts: false, isEol: true, eolFrom: "2026-01-01" },
    { name: "0.64", isLts: true, isEol: false, eolFrom: "2027-12-01" },
  ];
  check("la ligne la plus precise l'emporte", judge("v0.64.5.1", NESTED)?.cycle, "0.64");
}

console.log("\nCible atteinte");

// Le couple version-commit correspond aussi apres un echec : la variable porte
// deja la nouvelle valeur, que l'outil ne remet pas, et le deploiement rate a
// pour git_ref le commit de la cible. Sans la preuve d'un deploiement reussi,
// le releve levait la quarantaine et la cible repartait toutes les heures.
{
  const CIBLE = { sha: "a".repeat(40), version: "v0.63.18" };
  const releve = (status: string | null) => ({
    source: { repo: "exemple/metabase-scalingo", sha: CIBLE.sha },
    tool: { env: "METABASE_VERSION", version: CIBLE.version },
    deployment: status ? { id: "dep-1", status, at: "2026-10-30T10:00:00.000Z" } : null,
  });
  check("un deploiement reussi sur la cible l'atteint", targetReached(releve("success"), CIBLE), true);
  check("un deploiement rate ne l'atteint pas", targetReached(releve("build-error"), CIBLE), false);
  check("aucun deploiement connu ne l'atteint pas", targetReached(releve(null), CIBLE), false);
  check(
    "un deploiement reussi sur une autre version ne l'atteint pas",
    targetReached(releve("success"), { ...CIBLE, version: "v0.64.4.2" }),
    false,
  );
}

console.log("\nSens de l'ecart avec le manifeste");

{
  check("une cible anterieure recule", targetGoesBack("v0.64.4.2", "v0.63.18"), true);
  check("une cible posterieure non", targetGoesBack("v0.63.18", "v0.64.4.2"), false);
  check("une cible identique non", targetGoesBack("v0.63.18", "v0.63.18"), false);
  check("un correctif anterieur recule", targetGoesBack("v0.63.18", "v0.63.15"), true);
  // Lue comme 0.63.0, une version glissante passerait pour une descente face a
  // n'importe quel correctif de sa ligne.
  check("une cible glissante ne tranche pas", targetGoesBack("v0.63.18", "v0.63.x"), false);
  check("une version servie glissante non plus", targetGoesBack("v0.63.x", "v0.63.18"), false);
  check("une app sans variable de version ne tranche pas", targetGoesBack(null, "v0.63.18"), false);
  // Ecarter les lignes entre elles inversait les risques : la descente de
  // majeure, la plus destructrice, passait quand un correctif anterieur etait
  // refuse. Chez Metabase, la ligne est l'edition, et en descendre merite la
  // meme decision explicite.
  check("une descente de majeure recule", targetGoesBack("12.1.0", "11.6.3"), true);
  check("une montee de majeure non", targetGoesBack("1.27.4", "2.0.0"), false);
  check("l'Enterprise vers l'OSS recule", targetGoesBack("v1.52.2", "v0.64.4.2"), true);
  // Rien n'est compare au-dela des composants numeriques de tete : le filet a
  // ce trou, et la docstring le dit plutot que de le laisser surprendre.
  check("un suffixe non numerique n'est pas vu", targetGoesBack("1.27.4-2", "1.27.4-1"), false);

  // Le 2026-11-04 : la variable portait `latest`, alors v0.65.2, et v0.64.4.3 est
  // passee sur une base deja migree. Metabase a refuse de demarrer.
  check("latest en service ne se compare pas", runningVersionUnknown("latest", "v0.64.4.3"), true);
  check("un alias glissant en service non plus", runningVersionUnknown("v0.65.x", "v0.64.4.3"), true);
  check("une cible inchangee ne pose pas la question", runningVersionUnknown("latest", "latest"), false);
  check("une version epinglee en service se compare", runningVersionUnknown("v0.65.2", "v0.64.4.3"), false);
  check("une app sans variable reste un etat d'amorcage", runningVersionUnknown(null, "v0.64.4.3"), false);
}

console.log("\nFenetre de garde par defaut");

{
  // Sans fenetre, le parc betagouv concluait sur le seul statut du deploiement.
  check("une app qui ne declare rien recoit la fenetre du moteur", settleOf({}, {}), { window: 120 });
  check("les defauts du manifeste priment", settleOf({}, { settle: { window: 300 } }), { window: 300 });
  check("l'app prime sur les defauts, en bloc", settleOf({ settle: { window: 0 } }, { settle: { window: 300 } }), {
    window: 0,
  });
}

console.log("\nDeploiement en cours");

{
  // Un manifeste qui change ouvre un autre deploiement, avec son eclaireur. La
  // meme demande, elle, poursuit celui qui est ouvert.
  const fpApps = (fixture.apps as never[]);
  const fpBase = rolloutFingerprint(fpApps, null, false);
  check("la meme demande garde l'empreinte", rolloutFingerprint(fpApps, null, false), fpBase);
  check("une portee restreinte change l'empreinte", rolloutFingerprint(fpApps, "delta", false) === fpBase, false);
  check("le forcage change l'empreinte", rolloutFingerprint(fpApps, null, true) === fpBase, false);
  const fpBumped = JSON.parse(JSON.stringify(fixture.apps)) as Array<{ tool: { version: string } }>;
  fpBumped[0].tool.version = "v0.63.19";
  check("une cible qui bouge change l'empreinte", rolloutFingerprint(fpBumped as never[], null, false) === fpBase, false);
}

console.log("\nScopes des blobs du proxy");

{
  const scopes = apiScopes([{ app: "beta" }, { app: "alpha", paused: true }]);
  const methodsOf = (s: string) => s.slice(0, s.indexOf(":")).split("|");
  const pathOf = (s: string) => s.slice(s.indexOf(":") + 1);
  const about = (app: string) => scopes.filter((s) => pathOf(s).startsWith(`/v1/apps/${app}`));
  const writes = (list: string[]) => list.filter((s) => methodsOf(s).some((m) => m !== "GET"));

  check("une app normale peut deployer et poser ses variables", writes(about("beta")), [
    "GET|POST:/v1/apps/beta/variables",
    "PATCH:/v1/apps/beta/variables/*",
    "GET|POST:/v1/apps/beta/deployments",
  ]);
  check("une app en pause n'a que des GET", [about("alpha").length > 0, writes(about("alpha"))], [true, []]);
  check(
    "chaque route d'app nomme son app, aucun joker a la place du nom",
    scopes.filter((s) => pathOf(s).startsWith("/v1/apps/") && !/^\/v1\/apps\/(alpha|beta)(\/|$)/.test(pathOf(s))),
    [],
  );
  check("hors des apps, seules deux lectures globales", scopes.filter((s) => !pathOf(s).startsWith("/v1/apps/")), [
    "GET:/v1/apps",
    "GET:/v1/features/stacks",
  ]);
  check("aucun DELETE", scopes.filter((s) => methodsOf(s).includes("DELETE")), []);
  check(
    "la fenetre de garde lit evenements et conteneurs, sauf en pause",
    [about("beta").filter((s) => /\/(events|ps)$/.test(s)), about("alpha").filter((s) => /\/(events|ps)$/.test(s))],
    [["GET:/v1/apps/beta/events", "GET:/v1/apps/beta/ps"], []],
  );
  check(
    "les scopes ne dependent pas de l'ordre du manifeste",
    apiScopes([{ app: "alpha", paused: true }, { app: "beta" }]),
    scopes,
  );
  check("une base en pause est en lecture seule", writes(backupScopes(true)), []);
  check("une base active garde sauvegarde et montee de version", writes(backupScopes(false)), [
    "GET|POST:/api/databases/*/backups",
    "POST:/api/databases/*/upgrade",
  ]);

  const answer = (status: number, source: string | null, body: unknown) =>
    deniedByProxy(new Response(null, { status, headers: source ? { "X-FGP-Source": source } : {} }), JSON.stringify(body));
  check("un scope_denied du proxy est reconnu", answer(403, "proxy", { error: "scope_denied" }), true);
  check("un 403 de Scalingo n'est pas un refus du proxy", answer(403, "upstream", { error: "scope_denied" }), false);
  check("un autre refus du proxy non plus", answer(403, "proxy", { error: "target_forbidden" }), false);
}

console.log("\nChemins des donnees et des sorties");

check("par defaut, le parc se lit dans le repertoire courant", resolvePaths([], {}, "/parc"), {
  manifest: "/parc/manifest.yaml",
  lock: "/parc/lock.json",
  fgp: "/parc/fgp.json",
  outDir: "",
});
check(
  "en CI, les sorties vont sous RUNNER_TEMP",
  resolvePaths([], { RUNNER_TEMP: "/runner" }, "/parc").outDir,
  "/runner/scalingo-watcher",
);
check(
  "un chemin relatif part du repertoire courant",
  resolvePaths(["--manifest", "donnees/parc.yaml", "--lock=donnees/etat.json", "--out-dir", "sortie"], {}, "/parc"),
  { manifest: "/parc/donnees/parc.yaml", lock: "/parc/donnees/etat.json", fgp: "/parc/fgp.json", outDir: "/parc/sortie" },
);
check("un chemin absolu est garde tel quel", resolvePaths(["--fgp", "/ailleurs/fgp.json"], {}, "/parc").fgp, "/ailleurs/fgp.json");

const rejection = (argv: string[]) => {
  try {
    resolvePaths(argv, {}, "/parc");
    return "accepte";
  } catch (e) {
    return (e as Error).message;
  }
};
check("une option sans valeur est refusee", rejection(["--lock"]), "--lock attend une valeur");
check("une option suivie d'une autre est refusee", rejection(["--manifest", "--dry-run"]), "--manifest attend une valeur");
check("la forme --option=valeur est lue", resolvePaths(["--lock=etat.json"], {}, "/parc").lock, "/parc/etat.json");
check("une option repetable garde chaque valeur, sous ses deux formes", flagValues(["--region", "a", "--region=b"], "--region"), ["a", "b"]);
check("une option a valeur unique garde la derniere", flagValue(["--app", "a", "--app=b"], "--app"), "b");
check("--option= vide est refusee", (() => { try { flagValues(["--region="], "--region"); return null; } catch (e) { return (e as Error).message; } })(), "--region attend une valeur");

const outSandbox = mkdtempSync(join(tmpdir(), "scalingo-watcher-test-"));
try {
  const deep = join(outSandbox, "a", "b");
  const file = outFile({ ...resolvePaths([], {}, outSandbox), outDir: deep }, "incident.md");
  check("le repertoire de sortie est cree au besoin", [file, existsSync(deep)], [join(deep, "incident.md"), true]);
} finally {
  rmSync(outSandbox, { recursive: true, force: true });
}
{
  // Un nom fixe sous /tmp laissait un autre compte de la machine y poser un lien
  // et detourner les ecritures.
  const paths = resolvePaths([], {}, "/parc");
  const printed: string[] = [];
  const consoleLog = console.log;
  console.log = (...a: unknown[]) => void printed.push(a.join(" "));
  let first: string, second: string;
  try {
    first = outFile(paths, "incident.md");
    second = outFile(paths, "pr-body.md");
  } finally {
    console.log = consoleLog;
  }
  const dir = paths.outDir;
  check("le repertoire prive est affiche une fois, a sa creation", printed, [`Sorties de ce passage dans ${dir}`]);
  check(
    "sans --out-dir ni RUNNER_TEMP, les sorties vont dans un repertoire prive cree une fois",
    [dir.startsWith(join(tmpdir(), "scalingo-watcher-")), dir !== join(tmpdir(), "scalingo-watcher"), statSync(dir).mode & 0o077, [first, second].map((f) => join(dir, basename(f)) === f)],
    [true, true, 0, [true, true]],
  );
  rmSync(dir, { recursive: true, force: true });
}

console.log("\nVersion du lock");

const lockSandbox = mkdtempSync(join(tmpdir(), "scalingo-watcher-test-"));
const readLockVersion = (content: unknown) => {
  const f = join(lockSandbox, "lock.json");
  writeFileSync(f, JSON.stringify(content));
  try {
    return loadLock(f).version;
  } catch (e) {
    return (e as Error).message;
  }
};
try {
  check(
    "le lock de test se lit",
    Object.keys(loadLock(join(FIXTURES, "lock.json")).apps).length,
    fixture.apps.length,
  );
  check("un lock absent part vide", loadLock(join(lockSandbox, "absent.json")), { version: 2, generatedAt: null, apps: {} });
  check("un lock en version 1 est accepte", readLockVersion({ version: 1, generatedAt: null, apps: {} }), 1);
  check("un lock en version 2 est accepte", readLockVersion({ version: 2, generatedAt: null, apps: {} }), 2);
  check(
    "un lock d'une version superieure est refuse",
    /version 3.*jusqu'a la version 2/.test(String(readLockVersion({ version: 3, generatedAt: null, apps: {} }))),
    true,
  );
  check("un lock sans version est refuse", /version illisible/.test(String(readLockVersion({ apps: {} }))), true);
} finally {
  rmSync(lockSandbox, { recursive: true, force: true });
}

console.log("\nPull request de montee de base");

const upgrade = (app: string, to: string) => ({ app, from: "16.15.0-1", to });
check(
  "une seule base : son nom et sa cible",
  describeProposal([upgrade("alpha-metabase", "16.16.0-1")]).title,
  "Monter la base de alpha-metabase en 16.16.0-1",
);
check(
  "une cible commune est nommee une fois",
  describeProposal([upgrade("alpha-metabase", "16.16.0-1"), upgrade("gamma-metabase", "16.16.0-1")]).title,
  "Monter 2 bases en 16.16.0-1 : alpha-metabase, gamma-metabase",
);
const longNames = ["a", "b", "c", "d", "e"].map((x, i) => upgrade(`${x.repeat(20)}-metabase`, `16.1${6 + i}.0-1`));
check("un titre de plus de 100 caracteres ne garde que le compte", describeProposal(longNames).title, "Monter 5 bases d'un cran");

console.log("\nEcriture du manifeste");

// Variantes de forme du manifeste de test : la proposition de montee doit les
// traverser sans rien changer d'autre que les versions.
const indented4 = parseDocument(fixtureSrc).toString({ indent: 4 });
const flatList = parseDocument(fixtureSrc).toString({ indentSeq: false });
const annotated = fixtureSrc.replace("      version: 16.15.0-1\n", '      version: "16.15.0-1" # cran courant\n');
check("la forme du manifeste de test est reproduite", writeOptions(fixtureSrc), { indent: 2, indentSeq: true, lineWidth: 0 });
check("une indentation a quatre espaces est reconnue", writeOptions(indented4)?.indent, 4);
check("une liste non indentee est reconnue", writeOptions(flatList)?.indentSeq, false);

console.log("\nAvis de securite de l'amont");

// Chaque cas vient d'une forme reellement publiee par Metabase. Les avis du
// depot sont la seule source qui porte l'information pour un outil hors
// ecosysteme de paquets : ni Dependabot ni les alertes OSV de Renovate ne le
// voient, et ni le CVE ni le score CVSS ne peuvent servir de cle, la majorite
// des avis du depot n'en portant aucun.
const advisory = (
  ghsa: string,
  ranges: Array<[string, string]>,
  extra: Record<string, unknown> = {},
) =>
  ({
    ghsa_id: ghsa,
    cve_id: null,
    severity: "critical",
    summary: `avis ${ghsa}`,
    html_url: `https://github.com/metabase/metabase/security/advisories/${ghsa}`,
    published_at: "2026-10-28T00:00:00Z",
    withdrawn_at: null,
    vulnerabilities: ranges.map(([vulnerable_version_range, patched_versions]) => ({
      vulnerable_version_range,
      patched_versions,
    })),
    ...extra,
  }) as never;

/** Ce qu'un verdict dit, ramene a trois valeurs comparables. */
// Les avis sont ceux de Metabase, dont le module demande la lecture du `x`.
const judge = (advisories: unknown[], version: string, line = 1) => {
  const v = judgeAdvisories(advisories as never, version, line);
  return v ? [v.hits.map((h) => h.ghsa), v.fix, v.unreadable.map((u) => u.range)] : null;
};

// GHSA-v44v-x8x4-mvcw, critique, publiee le 2026-10-28, sans CVE ni score CVSS.
// Son `x` litteral designe l'edition : substitue par celle de la version jugee,
// sinon aucune plage ne correspond jamais et tout le parc passe pour indemne.
const CRITICAL = advisory("GHSA-v44v-x8x4-mvcw", [[">= x.64.0, < x.64.3.4", "x.64.3.4"]]);
check("le x litteral de l'edition est substitue", judge([CRITICAL], "v0.64.1.0"), [["GHSA-v44v-x8x4-mvcw"], "v0.64.3.4", []]);
check("la version corrigee en sort indemne", judge([CRITICAL], "v0.64.4.2"), [[], null, []]);
check("la version juste avant le correctif est couverte", judge([CRITICAL], "v0.64.3.3"), [["GHSA-v44v-x8x4-mvcw"], "v0.64.3.4", []]);
// Le quatrieme nombre compte : 0.64.3 est sous 0.64.3.4, pas a egalite.
check("une version a trois nombres se compare a une a quatre", judge([CRITICAL], "v0.64.3"), [["GHSA-v44v-x8x4-mvcw"], "v0.64.3.4", []]);

// Les deux lignes d'edition, 0.x pour l'OSS et 1.x pour l'Enterprise, ne sont
// jamais comparables : v1.52.2 date de 2024 quand v0.63.16 date de 2026.
check("le meme avis vise l'autre edition dans sa ligne", judge([CRITICAL], "v1.64.1.0"), [["GHSA-v44v-x8x4-mvcw"], "v1.64.3.4", []]);
const ENTERPRISE = advisory("GHSA-cwxq-fmxq-jv8h", [[">= 1.55.0, < 1.58.16", "1.58.16"]]);
check("un avis dont les numeros sont d'une autre edition ne concerne pas celle-ci", judge([ENTERPRISE], "v0.63.18"), [[], null, []]);
check("et concerne bien la sienne", judge([ENTERPRISE], "v1.57.0"), [["GHSA-cwxq-fmxq-jv8h"], "v1.58.16", []]);

// Une version flottante n'est comparable a rien : il n'y a pas de verdict a
// rendre, et surement pas "indemne".
check("une version flottante ne se juge pas", judge([CRITICAL], "latest"), null);
// Un alias glissant ne designe pas la version servie : lu comme 0.64.0 il
// tomberait dans toute plage ouverte en debut de ligne.
check("une version glissante non plus", judge([CRITICAL], "v0.64.x"), null);
// n8n ecrit une entree par ligne maintenue, sans borne basse. GHSA-892g-7hjg-m9qv
// tel que publie : 2.50.9, 3.5.6 et 3.6.1 corrigent chacune leur ligne. Lue
// entree par entree, `< 3.6.1` couvrait une 3.5.7 deja corrigee, et `< 3.5.6`
// toute la ligne 2.
const N8N = advisory("GHSA-892g-7hjg-m9qv", [
  ["< 2.50.9", ">= 2.50.9"],
  ["< 2.50.9", ">= 2.50.9"],
  ["< 3.5.6", ">= 3.5.6"],
  ["< 3.6.1", ">= 3.6.1"],
]);
check(
  "chaque ligne mineure de n8n se juge a sa propre borne",
  ["3.5.7", "3.5.5", "3.6.0", "3.6.1", "2.50.12", "2.50.8"].map((v) => [v, judge([N8N], v)]),
  [
    ["3.5.7", [[], null, []]],
    ["3.5.5", [["GHSA-892g-7hjg-m9qv"], "3.5.6", []]],
    ["3.6.0", [["GHSA-892g-7hjg-m9qv"], "3.6.1", []]],
    ["3.6.1", [[], null, []]],
    ["2.50.12", [[], null, []]],
    ["2.50.8", [["GHSA-892g-7hjg-m9qv"], "2.50.9", []]],
  ],
);
// GHSA-w6f8-8qh4-h3j4 ne borne que 2.49 et 3.4 : une 2.50, publiee apres le
// correctif de sa majeure, en sortait couverte par `< 3.4.0`. Sur les 100 avis
// du depot au 2026-12-15, la derniere 2.50 en relevait 18 a tort.
const N8N_MAJORS = advisory("GHSA-w6f8-8qh4-h3j4", [
  ["< 2.49.2", ">= 2.49.2"],
  ["< 3.4.0", ">= 3.4.0"],
]);
check(
  "la borne d'une autre majeure de n8n ne vaut pas pour celle-ci",
  ["2.50.12", "2.49.1"].map((v) => judge([N8N_MAJORS], v)),
  [
    [[], null, []],
    [["GHSA-w6f8-8qh4-h3j4"], "2.49.2", []],
  ],
);
// Une ligne que l'avis ne borne pas peut etre abandonnee, affectee sans
// correctif : sans borne de sa ligne, les autres valent toujours.
check(
  "sans borne de sa ligne, une version reste couverte par celle d'une ligne superieure",
  [judge([N8N], "3.4.2"), judge([advisory("GHSA-une-seule", [["< 3.6.1", ">= 3.6.1"]])], "3.5.7")],
  [
    [["GHSA-892g-7hjg-m9qv"], "3.6.1", []],
    [["GHSA-une-seule"], "3.6.1", []],
  ],
);
check("un avis retire est ignore", judge([advisory("GHSA-retire", [[">= x.63.0, < x.63.20", "x.63.20"]], { withdrawn_at: "2026-10-29T00:00:00Z" })], "v0.63.18"), [[], null, []]);

// Metabase publie des plages qu'aucune lecture ne devine : des disjonctions de
// lignes, des bornes basses sans operateur, de la prose. Une borne ignoree en
// silence ferait passer une version affectee pour indemne.
for (const form of [
  "<x.44.5,<x.43.7,<x.42.6,<x.41.9",
  "<x.42.3 <x.41.6, <x.40.7",
  "<= 0.48.6, <= 1.48.6",
  "0.63.0, < 0.63.20",
  "All enterprise versions < 0.63.x",
  "< 0.63.20, >= 0.63.30",
]) {
  check(`la plage ${JSON.stringify(form)} est illisible`, readRange(form, [0, 63, 18]), null);
}
for (const [form, read] of [
  [">= 0.63.0, < 0.63.20", { startIncl: "0.63.0", endExcl: "0.63.20" }],
  ["< x.63.20", { endExcl: "0.63.20" }],
  [" >= 0.63.0, <= 0.63.20", { startIncl: "0.63.0", endIncl: "0.63.20" }],
  ["> 0.63.0", { startExcl: "0.63.0" }],
  ["= 0.63.18", { startIncl: "0.63.18", endIncl: "0.63.18" }],
] as const) {
  check(`la plage ${JSON.stringify(form)} est lue`, readRange(form, [0, 63, 18]), read);
}

// Une plage illisible ne vaut ni affectation ni innocence. Sans correctif
// annonce au-dela, elle se dit : c'est le faux negatif silencieux qu'on evite.
const BLIND = advisory("GHSA-illisible", [["0.63.0, < 0.63.20", ""]]);
check("une plage illisible est signalee, non tenue pour indemne", judge([BLIND], "v0.63.18"), [[], null, ["0.63.0, < 0.63.20"]]);
// Mais le correctif que l'avis annonce lui-meme la tranche : au-dela, l'amont
// dit que la faille est corrigee, quelle que soit la forme de ses plages. Sans
// ce recours, les vieux avis de Metabase produisaient trente plages illisibles
// a chaque passage sur un parc dont aucune version n'etait affectee.
const OLD = advisory("GHSA-ancien", [["<x.44.5,<x.43.7", "0.44.5,1.44.5,0.43.7,1.43.7"]]);
check("un correctif annonce plus bas tranche la plage illisible", judge([OLD], "v0.63.18"), [[], null, []]);
check("et ne la tranche pas en dessous de lui", judge([OLD], "v0.42.0"), [[], null, ["<x.44.5,<x.43.7"]]);

// GHSA-69v7-pwxv-xxr3, publie le 2026-11-19 : une borne haute par ligne mineure,
// et `x64.8` sans point dans les correctifs. Lue comme une intersection, elle
// etait illisible pour toute la ligne 0.64 et cachait ses versions affectees.
const PER_LINE = advisory("GHSA-69v7-pwxv-xxr3", [["< x.58.42, < x.64.8, < x.65.6", "x.58.42, x64.8, x.65.6"]]);
check("la borne de sa ligne mineure juge la version", judge([PER_LINE], "v0.64.5.6"), [["GHSA-69v7-pwxv-xxr3"], "v0.64.8", []]);
check("au-dela de la borne de sa ligne, la version est indemne", judge([PER_LINE], "v0.64.8.4"), [[], null, []]);
check("la borne d'une autre ligne ne juge pas", judge([PER_LINE], "v0.65.2"), [["GHSA-69v7-pwxv-xxr3"], "v0.65.6", []]);
check("une ligne que l'avis ne nomme pas reste non concluante", judge([PER_LINE], "v0.60.3"), [[], null, ["< x.58.42, < x.64.8, < x.65.6"]]);
check("l'edition enterprise suit la meme lecture", judge([PER_LINE], "v1.64.5"), [["GHSA-69v7-pwxv-xxr3"], "v1.64.8", []]);
// Sans correctif de sa ligne, la borne exclue est la premiere version corrigee.
const NO_PATCH = advisory("GHSA-sans-correctif", [["<x.64.8,<x.65.6", ""]]);
check("sans correctif annonce, la borne exclue en tient lieu", judge([NO_PATCH], "v0.64.5.6"), [["GHSA-sans-correctif"], "v0.64.8", []]);
// Une disjonction qui melange les operateurs ne se devine pas.
const MIXED = advisory("GHSA-melange", [["<x.64.8, >= x.65.0", ""]]);
check("une disjonction aux operateurs melanges reste non concluante", judge([MIXED], "v0.64.5.6"), [[], null, ["<x.64.8, >= x.65.0"]]);

// Une faille connue sans correctif atteignable : elle est constatee, et rien
// n'est propose. Il n'existe pas toujours de version corrigee le jour ou on
// l'apprend.
const NO_FIX = advisory("GHSA-sans-correctif", [[">= x.63.0, < x.64.0", ""]]);
check("une faille sans correctif annonce ne propose rien", judge([NO_FIX], "v0.63.18"), [["GHSA-sans-correctif"], null, []]);
// Le correctif annonce peut aussi exister mais sortir de la ligne : monter
// d'edition n'est pas un correctif.
const CROSS = advisory("GHSA-autre-edition", [[">= x.63.0, < x.64.0", "1.64.0"]]);
check("un correctif hors de la ligne n'est pas atteignable", judge([CROSS], "v0.63.18"), [["GHSA-autre-edition"], null, []]);

// Le correctif doit sortir de TOUS les avis : une faille apparue apres la
// version en service rattrape la version visee, et la pull request proposerait
// une montee vers un etat encore vulnerable.
const FIRST = advisory("GHSA-premier", [[">= x.63.0, < x.63.10", "x.63.10"]]);
const LATER = advisory("GHSA-suivant", [[">= x.63.8, < x.63.15", "x.63.15"]]);
check("le correctif remonte au-dela d'un avis plus recent", judge([FIRST, LATER], "v0.63.5"), [["GHSA-premier"], "v0.63.15", []]);
check("les deux avis sont nommes quand ils couvrent tous deux", judge([FIRST, LATER], "v0.63.9"), [["GHSA-premier", "GHSA-suivant"], "v0.63.15", []]);

// Le prefixe v fait partie de la valeur chez Metabase : le buildpack la
// concatene telle quelle dans l'URL de telechargement.
check("le prefixe v de la version en service est conserve", judge([CRITICAL], "v0.64.1.0")?.[1], "v0.64.3.4");
check("et son absence aussi", judge([CRITICAL], "0.64.1.0")?.[1], "0.64.3.4");

console.log("\nPull request de montee de securite");

const upgrade2 = (app: string, to: string, tool = "Metabase") => ({ app, tool, from: "v0.63.18", to, advisories: ["GHSA-x"] });
check(
  "une seule app : l'outil, l'app et sa cible",
  describeAdvisoryProposal([upgrade2("alpha-metabase", "v0.63.20")]).title,
  "Monter Metabase de alpha-metabase en v0.63.20, avis de securite",
);
check(
  "une cible commune est nommee une fois",
  describeAdvisoryProposal([upgrade2("alpha-metabase", "v0.63.20"), upgrade2("gamma-metabase", "v0.63.20")]).title,
  "Monter Metabase en v0.63.20 sur 2 apps, avis de securite : alpha-metabase, gamma-metabase",
);
check(
  "un titre de plus de 100 caracteres ne garde que le compte",
  describeAdvisoryProposal(["a", "b", "c", "d", "e"].map((x, i) => upgrade2(`${x.repeat(20)}-metabase`, `v0.63.2${i}`))).title,
  "Monter Metabase sur 5 app(s), avis de securite",
);
check(
  "le corps dit pourquoi ce releve ne vit pas dans Renovate",
  /ecosysteme de paquets/.test(describeAdvisoryProposal([upgrade2("alpha-metabase", "v0.63.20")]).body),
  true,
);

console.log("\nSauvegarde, contre un fetch simule");

// Les controles ci-dessus lisent le source ; ceux-ci exercent la fonction. Le
// defaut du 2026-09-23 etait un ordre d'appels, ce qu'une regex ne voit pas.
const URL_BACKUPS = "https://db-api.osc-fr1.scalingo.com/api/databases/ad-1/backups";
const URL_TOKEN = "https://api.osc-fr1.scalingo.com/v1/apps/alpha-metabase/addons/ad-1/token";
const app = { app: "alpha-metabase", region: "osc-fr1" } as never;
const done = (id: string) => ({ id, status: "done", created_at: "2026-09-23T05:04:00Z" });
const running = (id: string) => ({ id, status: "running", created_at: "2026-09-23T05:04:00Z" });

// Chaque URL appelee depuis le dernier simulate(), pour les constats qui
// portent sur un appel qui ne doit PAS avoir lieu.
const simulatedUrls: string[] = [];

/** Repond aux appels attendus dans l'ordre, et note ce qui a ete demande. */
function simulate(responses: Record<string, Array<{ body: unknown; status?: number }>>) {
  const trace: string[] = [];
  simulatedUrls.length = 0;
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? "GET"} ${String(url)}`;
    simulatedUrls.push(key);
    trace.push(key.includes("/token") ? "jeton" : key.startsWith("POST") ? "demande" : "releve");
    const queue = responses[key];
    if (!queue?.length) throw new Error(`appel imprevu : ${key}`);
    const r = queue.shift()!;
    return new Response(JSON.stringify(r.body), {
      status: r.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as never;
  return trace;
}

let trace = simulate({
  [`POST ${URL_TOKEN}`]: [{ body: { addon: { token: "tok" } } }],
  [`GET ${URL_BACKUPS}`]: [
    { body: { database_backups: [done("vieille")] } },
    { body: { database_backups: [done("vieille"), done("neuve")] } },
  ],
  [`POST ${URL_BACKUPS}`]: [{ body: { database_backup: { id: "neuve" } } }],
});
check("rien en vol : la sauvegarde est demandee", await backupAddon(app, "ad-1"), {
  id: "neuve",
  at: "2026-09-23T05:04:00Z",
});
check("l'ordre est releve puis demande", trace, ["jeton", "releve", "demande", "releve"]);

// Le cas exact du blocage : une orpheline tournait encore, et le passage suivant
// en redemandait une plutot que de l'attendre.
const announced: string[] = [];
trace = simulate({
  [`POST ${URL_TOKEN}`]: [{ body: { addon: { token: "tok" } } }],
  [`GET ${URL_BACKUPS}`]: [
    { body: { database_backups: [done("vieille"), running("orpheline")] } },
    { body: { database_backups: [done("vieille"), done("orpheline")] } },
  ],
});
check(
  "une sauvegarde en cours est adoptee",
  await backupAddon(app, "ad-1", (l) => announced.push(l.trim())),
  { id: "orpheline", at: "2026-09-23T05:04:00Z" },
);
check("aucune seconde sauvegarde n'est demandee", trace.includes("demande"), false);
check("une seule ligne est annoncee", announced.length, 1);
check(
  "le rattachement annonce depuis quand elle tourne",
  /^sauvegarde orpheline deja en cours depuis .+, rattachement$/.test(announced[0] ?? ""),
  true,
);

// Une sauvegarde peut demarrer entre le releve et la demande, la plateforme en
// lancant elle-meme periodiquement.
simulate({
  [`POST ${URL_TOKEN}`]: [{ body: { addon: { token: "tok" } } }],
  [`GET ${URL_BACKUPS}`]: [
    { body: { database_backups: [] } },
    { body: { database_backups: [running("surgie")] } },
    { body: { database_backups: [done("surgie")] } },
  ],
  [`POST ${URL_BACKUPS}`]: [{ body: { error: "A backup is running" }, status: 400 }],
});
check("un 400 de sauvegarde concurrente est rattrape", await backupAddon(app, "ad-1"), {
  id: "surgie",
  at: "2026-09-23T05:04:00Z",
});

// Le rattrapage ne doit pas rejouer la liste blanche : db-api vient d'affirmer
// qu'une sauvegarde tourne, un statut imprevu ne doit pas le contredire.
simulate({
  [`POST ${URL_TOKEN}`]: [{ body: { addon: { token: "tok" } } }],
  [`GET ${URL_BACKUPS}`]: [
    { body: { database_backups: [] } },
    { body: { database_backups: [{ ...running("inattendue"), status: "uploading" }] } },
    { body: { database_backups: [done("inattendue")] } },
  ],
  [`POST ${URL_BACKUPS}`]: [{ body: { error: "A backup is running" }, status: 400 }],
});
// Rendu plutot que jete, pour que la regression sorte en ECHEC lisible au lieu
// d'interrompre le fichier.
let adopted: unknown;
try {
  adopted = await backupAddon(app, "ad-1");
} catch (e) {
  adopted = `leve : ${(e as Error).message.slice(0, 80)}`;
}
check("un statut hors de la liste blanche est quand meme adopte", adopted, {
  id: "inattendue",
  at: "2026-09-23T05:04:00Z",
});

simulate({
  [`POST ${URL_TOKEN}`]: [{ body: { addon: { token: "tok" } } }],
  [`GET ${URL_BACKUPS}`]: [{ body: { database_backups: [] } }],
  [`POST ${URL_BACKUPS}`]: [{ body: { error: "plan does not allow backups" }, status: 400 }],
});
let thrown = "";
try {
  await backupAddon(app, "ad-1");
} catch (e) {
  thrown = (e as Error).message;
}
check("tout autre refus remonte", /plan does not allow backups/.test(thrown), true);

simulate({
  [`POST ${URL_TOKEN}`]: [{ body: { addon: { token: "tok" } } }],
  [`GET ${URL_BACKUPS}`]: [
    { body: { database_backups: [running("lente")] } },
    { body: { database_backups: [running("lente")] } },
  ],
});
let abandoned = "";
try {
  await backupAddon(app, "ad-1", () => {}, { timeoutMs: -1, pollMs: 0 });
} catch (e) {
  abandoned = (e as Error).message;
}
check(
  "l'abandon dit le statut lu, son age et le nombre de lectures",
  /^sauvegarde lente non conclue apres .+, statut relu 1 fois, dernier : running, en vol depuis .+$/.test(abandoned),
  true,
);

// Une entree absente de la liste etait rendue par le meme message que le statut
// en vol : rien ne permettait de les distinguer dans un rapport d'incident.
simulate({
  [`POST ${URL_TOKEN}`]: [{ body: { addon: { token: "tok" } } }],
  [`GET ${URL_BACKUPS}`]: [{ body: { database_backups: [] } }, { body: { database_backups: [] } }],
  [`POST ${URL_BACKUPS}`]: [{ body: { database_backup: { id: "fantome" } } }],
});
let ghost = "";
try {
  await backupAddon(app, "ad-1", () => {}, { timeoutMs: -1, pollMs: 0 });
} catch (e) {
  ghost = (e as Error).message;
}
check(
  "une entree absente de la liste n'est pas donnee en cours",
  /^sauvegarde fantome non conclue apres .+, statut relu 1 fois, dernier : absente de la liste$/.test(ghost),
  true,
);

// Les constats ci-dessus sortent au premier releve de la boucle : sans les deux
// suivants, ni le sommeil ni le compteur de relectures n'etait exerce, et
// deplacer `let reads = 0` dans la boucle sortait vert.
trace = simulate({
  [`POST ${URL_TOKEN}`]: [{ body: { addon: { token: "tok" } } }],
  [`GET ${URL_BACKUPS}`]: [
    { body: { database_backups: [] } },
    { body: { database_backups: [running("patiente")] } },
    { body: { database_backups: [running("patiente")] } },
    { body: { database_backups: [done("patiente")] } },
  ],
  [`POST ${URL_BACKUPS}`]: [{ body: { database_backup: { id: "patiente" } } }],
});
check(
  "la boucle attend plusieurs releves avant de conclure",
  await backupAddon(app, "ad-1", () => {}, { timeoutMs: 5000, pollMs: 1 }),
  { id: "patiente", at: "2026-09-23T05:04:00Z" },
);
check("elle a relu jusqu'a la conclusion", trace.filter((t) => t === "releve").length, 4);

simulate({
  [`POST ${URL_TOKEN}`]: [{ body: { addon: { token: "tok" } } }],
  // Large file : la patience expire bien avant, un sommeil valant au moins une
  // milliseconde. Une file juste assez longue rendrait le constat tributaire de
  // la machine.
  [`GET ${URL_BACKUPS}`]: Array.from({ length: 400 }, () => ({
    body: { database_backups: [running("interminable")] },
  })),
});
let reread = 0;
try {
  await backupAddon(app, "ad-1", () => {}, { timeoutMs: 30, pollMs: 1 });
} catch (e) {
  reread = Number(/statut relu (\d+) fois/.exec((e as Error).message)?.[1] ?? 0);
}
check("le compteur de relectures suit la boucle", reread > 1, true);

console.log("\nSections du rapport, contre un fetch simule");

const releases = (...tags: string[]) => ({ body: tags.map((tag_name) => ({ tag_name, draft: false, prerelease: false })) });
simulate({
  // v1.64.2 est plus haute mais d'une autre edition : seule v0.63.20 compte.
  "GET https://api.github.com/repos/metabase/metabase/releases?per_page=100": [releases("v1.64.2", "v0.63.20", "v0.63.18")],
  "GET https://api.github.com/repos/exemple/outil/releases?per_page=100": [releases("2.1.0", "2.0.0")],
  [`GET https://api.github.com/repos/exemple/metabase-scalingo/branches/main`]: [{ body: { commit: { sha: "a".repeat(40) } } }],
});
const reportApp = (app: string, tool: Record<string, unknown>) =>
  ({ ...fixture.apps[0], app, tool }) as never;
const sections = await describeTools(
  [
    fixture.apps[0] as never,
    reportApp("nginx-maison", { env: "NGINX_VERSION", version: "1.27.4" }),
    reportApp("outil-maison", { env: "OUTIL_MAISON_VERSION", version: "2.0.0", upstream: { repo: "exemple/outil" } }),
  ],
  loadLock(join(FIXTURES, "lock.json")),
);
check(
  "une section par outil, titree d'apres lui",
  sections.filter((l) => l.startsWith("## ")),
  ["## Metabase", "## Nginx", "## Outil maison"],
);
const rowOf = (app: string) => sections.find((l) => l.startsWith(`| [${app}]`)) ?? "";
check(
  "la version disponible reste dans la ligne de l'edition",
  rowOf("alpha-metabase").includes(
    "| [v0.63.18](https://github.com/metabase/metabase/releases/tag/v0.63.18) | [v0.63.20](https://github.com/metabase/metabase/releases/tag/v0.63.20) |",
  ),
  true,
);
check("un outil sans amont connu le dit", rowOf("nginx-maison").includes("| 1.27.4 | amont inconnu |"), true);
check(
  "les liens de release suivent tool.upstream",
  rowOf("outil-maison").includes("| [2.0.0](https://github.com/exemple/outil/releases/tag/2.0.0) | [2.1.0](https://github.com/exemple/outil/releases/tag/2.1.0) |"),
  true,
);

simulate({
  "GET https://api.github.com/repos/n8n-io/n8n/releases?per_page=100": [
    releases("n8n@3.6.4", "stable", "v2", "n8n@2.50.12", "n8n@2.50.9"),
  ],
  [`GET https://api.github.com/repos/exemple/metabase-scalingo/branches/main`]: [{ body: { commit: { sha: "a".repeat(40) } } }],
});
const n8nRow =
  (await describeTools([reportApp("n8n-maison", { env: "N8N_VERSION", version: "2.50.9" })], loadLock(join(FIXTURES, "lock.json")))).find(
    (l) => l.startsWith("| [n8n-maison]"),
  ) ?? "";
check(
  "n8n : la version disponible se lit sous le prefixe, et le lien le remet",
  n8nRow.includes(
    "| [2.50.9](https://github.com/n8n-io/n8n/releases/tag/n8n%402.50.9) | [2.50.12](https://github.com/n8n-io/n8n/releases/tag/n8n%402.50.12) |",
  ),
  true,
);

console.log("\nValeurs hors forme dans les URL GitHub");

check("un depot owner/name est accepte", isRepoRef("betagouv/oauth2-proxy-buildpack"), true);
check("un segment de remontee est refuse", isRepoRef("../.."), false);
// C'est ce que parseBuildpackRef rend quand l'URL du journal ne designe pas
// GitHub : la valeur arrivait telle quelle dans un chemin d'URL.
check("une URL brute de journal de build est refusee", isRepoRef("https://exemple.test/bp.tgz"), false);
check("un depot sans barre est refuse", isRepoRef("metabase-buildpack"), false);
check("un sha de 40 hexa est accepte", isShaRef("a".repeat(40)), true);
// git_ref sait valoir un nom de branche, et le lock le recopie.
check("un nom de branche en guise de sha est refuse", isShaRef("master"), false);
check("un sha vide est refuse", isShaRef(""), false);
check("une branche a barre interne est acceptee", isBranchRef("feat/garde"), true);
check("une branche a remontee est refusee", isBranchRef("feat/../main"), false);
check("une branche a barre en tete est refusee", isBranchRef("/main"), false);

// describeTools recoit ses entrees telles quelles, sans passer par le schema :
// c'est par la qu'on exerce les gardes de branchHead et de buildpackMovedSince.
const entreeHorsForme = JSON.parse(JSON.stringify(fixture.apps[0])) as { source: { branch: string } };
entreeHorsForme.source.branch = "feat/../main";
simulate({
  "GET https://api.github.com/repos/metabase/metabase/releases?per_page=100": [releases("v0.63.18")],
});
await describeTools([entreeHorsForme as never], loadLock(join(FIXTURES, "lock.json")));
check(
  "une branche hors forme n'atteint pas l'API GitHub",
  simulatedUrls.filter((u) => u.includes("/branches/")),
  [],
);

console.log("\nCe que le journal de build dit des runtimes");

// Extrait d'un vrai journal du 2026-11-18, noms d'app retires, codes de
// couleur compris : multi-buildpack les laisse en tete de certaines lignes.
const VRAI_JOURNAL = [
  " \x1b[1m<-- Start deployment of exemple-metabase -->\x1b[0m",
  "       Fetching source code",
  "       Fetching deployment cache",
  "-----> Downloading custom buildpack https://github.com/Scalingo/multi-buildpack",
  "=====> Downloading Buildpack: https://github.com/Scalingo/buildpack-jvm-common.git",
  "=====> Detected Framework: JVM Common",
  "-----> Installing Azul Zulu OpenJDK 25.0.5.1",
  "=====> Downloading Buildpack: https://github.com/Scalingo/metabase-buildpack.git",
  "=====> Detected Framework: Metabase",
  "Downloading Metabase v0.64.5.6",
  "Installing Metabase v0.64.5.6",
  "Done",
  "=====> Downloading Buildpack: https://github.com/betagouv/oauth2-proxy-buildpack.git",
  "=====> Detected Framework: Oauth2Proxy",
  "downloading oauth2-proxy v7.15.5 from GitHub...",
  "/tmp/tmp.Lu8xRRETLy/oauth2-proxy.tar.gz: OK",
  " \x1b[0;36m Build complete, shipping your container...\x1b[0m",
].join("\n");

check("un vrai journal donne le JDK et oauth2-proxy, chacun rattache a son buildpack", readRuntimes(VRAI_JOURNAL), [
  { component: "jdk", name: "Azul Zulu OpenJDK", version: "25.0.5.1", buildpack: "Scalingo/buildpack-jvm-common" },
  { component: "oauth2-proxy", name: "oauth2-proxy", version: "v7.15.5", buildpack: "betagouv/oauth2-proxy-buildpack" },
]);
check(
  "la forme d'avant 2025-02-26 est lue comme une demande, pas comme une version installee",
  jvmCommon.read("-----> Installing OpenJDK 17... done"),
  { name: "OpenJDK", version: "17", exact: false },
);
check("un JDK fourni par l'app n'annonce aucune version", jvmCommon.read("-----> Using provided JDK"), null);
check("la ligne de Metabase n'est pas un JDK", jvmCommon.read("Installing Metabase v0.64.5.6"), null);
check("oauth2-proxy se lit sur sa propre ligne", proxyBuildpack.read("downloading oauth2-proxy v7.15.5 from GitHub..."), {
  name: "oauth2-proxy",
  version: "v7.15.5",
});
check(
  "les codes de couleur et une barre finale ne changent rien a la lecture",
  readRuntimes("=====> Downloading Buildpack: https://github.com/Scalingo/buildpack-jvm-common.git/\n\x1b[1m-----> Installing Azul Zulu OpenJDK 25.0.5.1\x1b[0m"),
  [{ component: "jdk", name: "Azul Zulu OpenJDK", version: "25.0.5.1", buildpack: "Scalingo/buildpack-jvm-common" }],
);
check(
  "une URL sans .git cache sa reference : le journal ne dit pas si le buildpack est epingle",
  readRuntimes("=====> Downloading Buildpack: https://github.com/Scalingo/buildpack-jvm-common\n-----> Installing Azul Zulu OpenJDK 25.0.4.1")[0]?.refHidden,
  true,
);
check("un journal sans runtime connu n'en invente pas", readRuntimes("-----> Downloading Buildpack: https://github.com/Scalingo/nodejs-buildpack\n-----> Installing binaries"), []);

console.log("\nPrevision du JDK d'un rebuild");

check(
  "le selecteur se lit comme java_properties::get",
  [
    readSelector("java.runtime.version=25\n"),
    readSelector("# commentaire\njava.runtime.version = zulu-21 \r\n"),
    readSelector("java.runtime.version 17"),
    readSelector("java.runtime.versionx=1\n"),
    readSelector("maven.version=3.9\n"),
    readSelector("java.runtime.version=\n"),
  ],
  ["25", "zulu-21", "17", null, null, null],
);
check(
  "la pile Scalingo devient la pile et l'inventaire d'Heroku",
  [inventoryTarget("scalingo-22"), inventoryTarget("scalingo-24-minimal"), inventoryTarget("scalingo-20")],
  [
    { file: "inventory.json", stack: "heroku-22" },
    { file: "inventory.json", stack: "heroku-24" },
    { file: "inventory-20.json", stack: "heroku-20" },
  ],
);

const artefact = (version: string, stacks = ["heroku-22", "heroku-24"]) => ({
  version,
  os: "linux",
  arch: "amd64",
  url: `https://exemple.test/${version}.tar.gz`,
  metadata: { distribution: "zulu", cedar_stacks: stacks },
});
const inventaire = (alias25: string): Inventory => ({
  version_aliases: { "25": alias25, "25.0.0": "25" },
  artifacts: [artefact("25"), artefact("25.0.4.1"), artefact("25.0.5.0.3"), artefact("25.0.5.1"), artefact("1.8.0_514", ["heroku-20"])],
});
check(
  "l'inventaire se resout comme inventory::query",
  [
    resolveJdk(inventaire("25.0.5.1"), "25", "heroku-22"),
    resolveJdk(inventaire("25.0.5.1"), "zulu-25", "heroku-24"),
    resolveJdk(inventaire("25.0.5.1"), "25.0.4.1", "heroku-22"),
    resolveJdk(inventaire("25.0.5.1"), "25.0.0", "heroku-22"),
    resolveJdk(inventaire("25.0.5.1"), "temurin-25", "heroku-22"),
    resolveJdk(inventaire("25.0.5.1"), "25", "heroku-20"),
  ],
  [
    { version: "25.0.5.1", alias: "25" },
    { version: "25.0.5.1", alias: "25" },
    { version: "25.0.4.1", alias: null },
    { version: "25", alias: "25.0.0" },
    null,
    null,
  ],
);
check(
  "les versions de JDK se comparent composant par composant, quelle que soit leur forme",
  [cmpJdk("25.0.5.1", "25.0.5.0.3") > 0, cmpJdk("25.0.5.0.3", "25.0.5") > 0, cmpJdk("1.8.0_514", "1.8.0_512") > 0, cmpJdk("25.0.5.1", "25.0.5.1")],
  [true, true, true, 0],
);

const reponses = (table: Record<string, Fetched>) => async (url: string): Promise<Fetched> => (url in table ? table[url] : { status: 404, body: "" });
const RAW = "https://raw.githubusercontent.com";
const SOURCE = { repo: "exemple/metabase-scalingo", sha: "a".repeat(40) };
const PROPS = `${RAW}/exemple/metabase-scalingo/${"a".repeat(40)}/system.properties`;
const INV_SCALINGO = `${RAW}/Scalingo/buildpack-jvm-common/HEAD/inventory.json`;
const prevoir = (table: Record<string, Fetched>, ref: string | null = null) =>
  forecastJdk({ ref, stack: "scalingo-22", source: SOURCE }, reponses(table));
check(
  "la prevision suit le system.properties du commit deploye et l'inventaire du buildpack",
  [
    await prevoir({ [PROPS]: { status: 200, body: "java.runtime.version=25\n" }, [INV_SCALINGO]: { status: 200, body: JSON.stringify(inventaire("25.0.5.1")) } }),
    await prevoir({ [INV_SCALINGO]: { status: 200, body: JSON.stringify(inventaire("25.0.5.1")) } }),
    await prevoir({ [PROPS]: null }),
    await prevoir({ [PROPS]: { status: 502, body: "" } }),
    await prevoir({ [PROPS]: { status: 200, body: "java.runtime.version=25\n" } }),
    await prevoir({ [PROPS]: { status: 200, body: "java.runtime.version=25\n" }, [INV_SCALINGO]: { status: 200, body: "<html>" } }),
    await prevoir(
      {
        [PROPS]: { status: 200, body: "java.runtime.version=25\n" },
        [`${RAW}/Scalingo/buildpack-jvm-common/v189/inventory.json`]: { status: 200, body: JSON.stringify(inventaire("25.0.4.1")) },
      },
      "v189",
    ),
  ],
  [
    { version: "25.0.5.1", alias: "25" },
    { none: "majeure non fixée par system.properties", failed: false },
    { none: "system.properties illisible", failed: true },
    { none: "system.properties illisible", failed: true },
    { none: "inventaire illisible", failed: true },
    { none: "inventaire illisible", failed: true },
    { version: "25.0.4.1", alias: "25" },
  ],
);

const INV_HEROKU = `${RAW}/heroku/heroku-buildpack-jvm-common/HEAD/inventory.json`;
const enHistoire = (sha: string, alias: string): Record<string, Fetched> => ({
  [`${RAW}/heroku/heroku-buildpack-jvm-common/${sha}/inventory.json`]: { status: 200, body: JSON.stringify(inventaire(alias)) },
});
const commits = (...shas: Array<[string, string]>) => async <T>() => shas.map(([sha, date]) => ({ sha, commit: { committer: { date } } })) as T;
const sansHistorique = async <T>() => null as T | null;
const SHA_C = "c".repeat(40);
const SHA_D = "d".repeat(40);
const SHA_E = "e".repeat(40);
check(
  "le retard de Scalingo se date au premier commit d'Heroku qui porte la version",
  [
    await upstreamLag("25", "25.0.5.1", reponses({ [INV_HEROKU]: { status: 200, body: JSON.stringify(inventaire("25.0.5.1")) } }), sansHistorique),
    await upstreamLag(
      "25",
      "25.0.5.0.3",
      reponses({
        [INV_HEROKU]: { status: 200, body: JSON.stringify(inventaire("25.0.5.1")) },
        ...enHistoire(SHA_C, "25.0.5.1"),
        ...enHistoire(SHA_D, "25.0.5.1"),
        ...enHistoire(SHA_E, "25.0.5.0.3"),
      }),
      commits([SHA_C, "2026-11-18T03:45:59Z"], [SHA_D, "2026-11-10T00:00:00Z"], [SHA_E, "2026-10-29T10:10:45Z"]),
    ),
    await upstreamLag(
      "25",
      "25.0.5.0.3",
      reponses({ [INV_HEROKU]: { status: 200, body: JSON.stringify(inventaire("25.0.5.1")) }, ...enHistoire(SHA_C, "25.0.5.1") }),
      commits([SHA_C, "2026-11-18T03:45:59Z"]),
    ),
    await upstreamLag("25", "25.0.5.0.3", reponses({ [INV_HEROKU]: { status: 200, body: JSON.stringify(inventaire("25.0.5.1")) } }), sansHistorique),
    await upstreamLag("25", "25.0.5.0.3", reponses({}), sansHistorique),
    await upstreamLag(
      "25",
      "25.0.5.0.3",
      reponses({ [INV_HEROKU]: { status: 200, body: JSON.stringify(inventaire("25.0.5.1")) }, ...enHistoire(SHA_C, "25.0.5.1") }),
      commits([SHA_C, "2026-11-18T03:45:59Z"], [SHA_D, "2026-11-10T00:00:00Z"]),
    ),
    await upstreamLag(
      "25",
      "25.0.5.0.3",
      reponses({ [INV_HEROKU]: { status: 200, body: JSON.stringify(inventaire("25.0.5.1")) }, ...enHistoire(SHA_C, "25.0.5.0.3") }),
      commits([SHA_C, "2026-11-18T03:45:59Z"]),
    ),
  ],
  [
    { lag: null },
    { lag: { alias: "25", scalingo: "25.0.5.0.3", upstream: "25.0.5.1", since: "2026-11-10T00:00:00Z", atLeast: false } },
    { lag: { alias: "25", scalingo: "25.0.5.0.3", upstream: "25.0.5.1", since: "2026-11-18T03:45:59Z", atLeast: true } },
    { lag: { alias: "25", scalingo: "25.0.5.0.3", upstream: "25.0.5.1", since: null, atLeast: false } },
    { unreadable: "inventaire de heroku/heroku-buildpack-jvm-common illisible" },
    { lag: { alias: "25", scalingo: "25.0.5.0.3", upstream: "25.0.5.1", since: "2026-11-18T03:45:59Z", atLeast: true } },
    { lag: null },
  ],
);

console.log("\nRegle d'age et build consigne");

const MAINTENANT = Date.parse("2026-11-19T12:00:00Z");
check(
  `un build se refait a partir de ${REBUILD_AFTER_DAYS} jours pleins, et seulement sur une date lisible`,
  [
    staleBuildDays("2026-11-12T12:00:01Z", MAINTENANT),
    staleBuildDays("2026-11-12T12:00:00Z", MAINTENANT),
    staleBuildDays("2026-10-01T00:00:00Z", MAINTENANT),
    staleBuildDays("pas une date", MAINTENANT),
    staleBuildDays(null, MAINTENANT),
  ],
  [null, 7, 49, null, null],
);
check(
  "la plage des rebuilds par age va de 0 h inclus a 5 h exclus, en UTC",
  ["2026-11-19T23:59:00Z", "2026-11-19T00:00:00Z", "2026-11-19T04:59:00Z", "2026-11-19T05:00:00Z", "2026-11-19T03:00:00+02:00"].map((t) =>
    inRebuildWindow(Date.parse(t)),
  ),
  [false, true, true, false, true],
);
const JDK_LU = [{ component: "jdk", name: "Azul Zulu OpenJDK", version: "25.0.5.0.3", buildpack: "Scalingo/buildpack-jvm-common" }];
check(
  "un journal illisible garde les runtimes du meme deploiement, jamais ceux d'un autre",
  [
    keptBuild({ deployment: "dep-1", version: "v1", stack: "img", runtimes: null }, { deployment: "dep-1", version: "v1", stack: "img", runtimes: JDK_LU }),
    keptBuild({ deployment: "dep-2", version: "v1", stack: "img", runtimes: null }, { deployment: "dep-1", version: "v1", stack: "img", runtimes: JDK_LU }),
    keptBuild(undefined, { deployment: "dep-1", version: "v1", stack: "img", runtimes: JDK_LU }),
    keptBuild({ deployment: "dep-2", version: "v1", stack: "img", runtimes: [] }, { deployment: "dep-1", version: "v1", stack: "img", runtimes: JDK_LU }),
  ],
  [
    { deployment: "dep-1", version: "v1", stack: "img", runtimes: JDK_LU },
    { deployment: "dep-2", version: "v1", stack: "img", runtimes: null },
    { deployment: "dep-1", version: "v1", stack: "img", runtimes: JDK_LU },
    { deployment: "dep-2", version: "v1", stack: "img", runtimes: [] },
  ],
);

const CIBLE = { sha: "a".repeat(40), version: "v0.63.18" };
const BUILD_EN_SERVICE: { deployment: string; version: string | null; stack: null; runtimes: null } = {
  deployment: "dep-1",
  version: "v0.63.18",
  stack: null,
  runtimes: null,
};
const LOCK_CONFORME = {
  source: { repo: "exemple/metabase-scalingo", sha: CIBLE.sha },
  tool: { env: "METABASE_VERSION", version: "v0.63.18" },
  buildpacks: [],
  deployment: { id: "dep-1", status: "success", at: "2026-11-01T00:00:00.000Z" },
  build: BUILD_EN_SERVICE,
  backup: null,
  quarantine: null,
};
const deploiement = (id: string, status: string, git_ref: string = CIBLE.sha) => ({ id, status, created_at: "2026-11-01T00:00:00.000Z", git_ref });
const refus = (lock: Parameters<typeof rebuildRefusal>[0], liste: ReturnType<typeof deploiement>[], variable: string | null, lift = false) =>
  rebuildRefusal(lock, liste, variable, CIBLE, "METABASE_VERSION", lift)?.outcome ?? null;
const versionDuBuild = (version: string | null) => ({ ...LOCK_CONFORME, build: { ...BUILD_EN_SERVICE, version } });
check(
  "un rebuild ne part que sur le build en service, au meme commit, a la meme version, variable comprise",
  [
    refus(LOCK_CONFORME, [deploiement("dep-1", "success")], "v0.63.18"),
    refus(LOCK_CONFORME, [deploiement("dep-2", "build-error"), deploiement("dep-1", "success")], "v0.63.18"),
    refus(LOCK_CONFORME, [deploiement("dep-2", "success"), deploiement("dep-1", "success")], "v0.63.18"),
    refus(LOCK_CONFORME, [deploiement("dep-2", "build-error")], "v0.63.18"),
    refus(LOCK_CONFORME, [deploiement("dep-1", "success", "main")], "v0.63.18"),
    refus(versionDuBuild("v0.63.17"), [deploiement("dep-1", "success")], "v0.63.18"),
    refus(versionDuBuild("v0.63.17"), [deploiement("dep-1", "success")], "v0.63.18", true),
    refus(versionDuBuild(null), [deploiement("dep-1", "success")], "v0.63.18"),
    refus(LOCK_CONFORME, [deploiement("dep-1", "success")], "v0.63.19"),
  ],
  [null, null, "skipped-state", "skipped-state", "up-to-date", "skipped-state", "quarantined-skip", "skipped-state", "skipped-state"],
);
const NUIT_FIXE = Date.parse("2026-11-20T03:00:00.000Z");
const plan = (lock: Parameters<typeof rebuildPlan>[0], suspendu: string | null, now: number, rebuild: boolean, reconcile: boolean) => {
  const r = rebuildPlan(lock, suspendu, now, { rebuild, reconcile });
  return r === null ? null : "due" in r ? `due : ${r.due}` : `plus tard : ${r.later}`;
};
const { build: _sansBuild, ...SANS_BUILD } = LOCK_CONFORME;
check(
  "le plan d'un rebuild : --rebuild d'abord, puis l'age, le build releve, la suspension et la plage",
  [
    plan(LOCK_CONFORME, "r/x", Date.parse("2026-11-20T12:00:00.000Z"), true, false),
    plan(LOCK_CONFORME, null, NUIT_FIXE, false, false),
    plan({ ...LOCK_CONFORME, deployment: { ...LOCK_CONFORME.deployment, at: "2026-11-15T00:00:00.000Z" } }, null, NUIT_FIXE, false, true),
    plan(SANS_BUILD, null, NUIT_FIXE, false, true),
    plan(LOCK_CONFORME, "r/x", NUIT_FIXE, false, true),
    plan(LOCK_CONFORME, null, Date.parse("2026-11-20T12:00:00.000Z"), false, true),
    plan(LOCK_CONFORME, null, NUIT_FIXE, false, true),
  ],
  [
    "due : demande par --rebuild",
    null,
    null,
    "plus tard : build du 2026-11-01, vieux de 19 jours, build en service pas encore releve",
    "plus tard : build du 2026-11-01, vieux de 19 jours, rebuilds par age suspendus",
    "plus tard : build du 2026-11-01, vieux de 19 jours, refait entre 0 h et 5 h UTC",
    "due : build du 2026-11-01, vieux de 19 jours",
  ],
);
const appsSuspension = [
  { app: "alpha", region: "r", paused: false },
  { app: "beta", region: "r", paused: true },
] as unknown as Parameters<typeof rebuildSuspendedBy>[1];
const suspensionDe = (marques: string[]) =>
  rebuildSuspendedBy(
    {
      version: 1,
      generatedAt: "",
      apps: Object.fromEntries(marques.map((k) => [k, { ...LOCK_CONFORME, quarantine: { target: CIBLE, reason: "build-error", at: "", deploymentId: null, rebuild: true as const } }])),
    } as unknown as Parameters<typeof rebuildSuspendedBy>[0],
    appsSuspension,
  );
check(
  "seule une app active du manifeste suspend les rebuilds, jamais une app en pause ni une orpheline",
  [suspensionDe(["r/beta"]), suspensionDe(["r/orpheline"]), suspensionDe(["r/beta", "r/alpha"])],
  [null, null, "r/alpha"],
);
const perdu = { target: CIBLE, reason: LOST_VERDICT, at: "", deploymentId: "dep-2", rebuild: true as const };
const releve = (id: string, status: string) => ({ ...LOCK_CONFORME, deployment: { id, status, at: "" } });
check(
  "le verdict perdu d'un rebuild se lit au releve sur le meme deploiement",
  [
    keptQuarantine(releve("dep-2", "success"), CIBLE, perdu),
    keptQuarantine(releve("dep-2", "build-error"), CIBLE, perdu)?.reason,
    keptQuarantine(releve("dep-2", "building"), CIBLE, perdu)?.reason,
    keptQuarantine(releve("dep-3", "success"), CIBLE, perdu),
  ],
  [null, "build-error, constate au releve", LOST_VERDICT, null],
);
check(
  "un rebuild reussi rend le role d'eclaireur sans valider la vague",
  scoutAfter({ scout: "r/a", scoutPassed: false, interruptedScouts: 1, stopped: null }, "r/a", "rebuilt"),
  { scout: null, scoutPassed: false, interruptedScouts: 0, stopped: null },
);
check(
  "--rebuild change l'empreinte du deploiement, son absence ne la change pas",
  [rolloutFingerprint([], null, false) === rolloutFingerprint([], null, false, false), rolloutFingerprint([], null, false) === rolloutFingerprint([], null, false, true)],
  [true, false],
);

console.log("\nCommandes lancees hors du depot, contre un fetch simule");

// Le moteur tourne depuis la racine du depot consommateur sans y etre installe.
// Chaque passage part donc d'un repertoire courant vide, le parc a cote et les
// sorties ailleurs, et chaque appel reseau est releve.
const FAKE_FETCH = pathToFileURL(join(FIXTURES, "fetch-mock.ts")).href;
const lockFixture = readFileSync(join(FIXTURES, "lock.json"), "utf8");

const appKey = (a: Record<string, unknown>) => `${a.region}/${a.app}`;
const versionOf = (a: Record<string, unknown>) => (a.database as { version: string }).version;
const versions = Object.fromEntries(fixture.apps.filter((a) => a.database).map((a) => [appKey(a), versionOf(a)]));
const managed = fixture.apps.filter((a) => a.database && !a.paused).map(appKey).sort();

// Les acces du poste ou de la CI n'atteignent jamais un passage de test, meme
// contre un fetch simule.
const envWithoutAccess = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !["FGP_KEY", "SCALINGO_API_TOKEN", "RUNNER_TEMP", "GITHUB_REPOSITORY", "FGP_URL"].includes(k)),
);

type Sandbox = { root: string; cwd: string; fleet: string; outDir: string };
const sandboxes: string[] = [];

function sandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "scalingo-watcher-test-"));
  sandboxes.push(root);
  const b = { root, cwd: join(root, "ici"), fleet: join(root, "parc"), outDir: join(root, "sortie") };
  mkdirSync(b.cwd);
  mkdirSync(b.fleet);
  for (const f of ["manifest.yaml", "lock.json"]) copyFileSync(join(FIXTURES, f), join(b.fleet, f));
  return b;
}

function run(b: Sandbox, script: string, args: string[], env: Record<string, string> = {}, fakeFetch = FAKE_FETCH) {
  const trace = join(b.root, "trace.txt");
  rmSync(trace, { force: true });
  const child = spawnSync(process.execPath, ["--import", fakeFetch, join(SRC, script), ...args], {
    cwd: b.cwd,
    encoding: "utf8",
    // Une regression qui relancerait la vague attendrait sinon les delais de
    // deploiement et de sauvegarde, soit des dizaines de minutes.
    timeout: 60_000,
    env: { ...envWithoutAccess, TRACE: trace, VERSIONS: JSON.stringify(versions), ...env },
  });
  return {
    status: child.status,
    output: `${child.stdout}${child.stderr}`,
    calls: existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : [],
  };
}

const listDir = (dir: string) => (existsSync(dir) ? readdirSync(dir).sort() : null);
const FLEET = ["--manifest", "../parc/manifest.yaml", "--lock", "../parc/lock.json"];

try {
  const b = sandbox();
  const validation = run(b, "apply.ts", ["--validate", "--manifest", "../parc/manifest.yaml"]);
  check(
    "--validate lit le manifeste designe, avec le schema du moteur",
    [validation.status, /valide : 4 app\(s\)/.test(validation.output)],
    [0, true],
  );

  // Les controles de donnees du parc, qui lisaient autrefois le parc reel ici
  // meme, tournent desormais dans --validate.
  const validateVariant = (label: string, manifestSrc: string, lockSrc = lockFixture) => {
    const v = sandbox();
    writeFileSync(join(v.fleet, "manifest.yaml"), manifestSrc);
    writeFileSync(join(v.fleet, "lock.json"), lockSrc);
    const out = run(v, "apply.ts", ["--validate", ...FLEET]);
    return [label, out.status, out.output.split("\n").filter((l) => l.startsWith("  ")).map((l) => l.trim())];
  };
  check(
    "le parc de test passe les controles de donnees",
    validateVariant("gabarit", fixtureSrc),
    ["gabarit", 0, []],
  );
  check(
    "les controles ne dependent pas de l'indentation",
    validateVariant("quatre espaces", indented4),
    ["quatre espaces", 0, []],
  );
  // Arrive en alignant une app sur le depot des autres : Renovate cherchait
  // une branche qui n'existe pas.
  check(
    "une annotation git-refs qui designe un autre depot est refusee",
    validateVariant("depot", fixtureSrc.replace("depName=exemple/metabase-scalingo", "depName=exemple/ancien-depot")),
    ["depot", 1, ["osc-fr1/alpha-metabase : l'annotation de sha designe exemple/ancien-depot, le depot declare est exemple/metabase-scalingo"]],
  );
  check(
    "un sha sans annotation est refuse",
    validateVariant("sha", fixtureSrc.replace("      # renovate: datasource=git-refs depName=exemple/metabase-scalingo\n", "")),
    [
      "sha",
      1,
      ["osc-fr1/alpha-metabase : sha n'est pas precede de son annotation # renovate: datasource=git-refs depName=exemple/metabase-scalingo, Renovate ne le suit pas"],
    ],
  );
  check(
    "une version sans annotation est refusee",
    validateVariant("version", fixtureSrc.replace("      # renovate: datasource=github-releases depName=metabase/metabase\n", "")),
    ["version", 1, ["osc-fr1/alpha-metabase : tool.version n'est pas precedee de son annotation # renovate:, Renovate ne la suit pas"]],
  );
  // Renovate ne relit paused qu'ecrit `true` : `True` ou un alias mettent l'app
  // en pause pour le moteur, et Renovate y proposerait encore des montees.
  check(
    "une pause que Renovate ne relit pas est refusee",
    validateVariant("True", fixtureSrc.replace("    paused: true\n", "    paused: True\n")),
    [
      "True",
      1,
      [
        "osc-fr1/beta-metabase : paused vaut true, Renovate lit false : l'ecrire `paused: true` en minuscules, sans alias",
        "osc-fr1/beta-metabase : paused vaut true, Renovate lit false : l'ecrire `paused: true` en minuscules, sans alias",
      ],
    ],
  );
  check(
    "un bloc d'app coupe par une ligne en tiret est refuse",
    validateVariant("tiret", fixtureSrc.replace("      version: 16.15.0-1\n", "      version: >-\n        16.15.0\n        -1\n")),
    [
      "tiret",
      1,
      [
        "osc-fr1/alpha-metabase : Renovate ne releve pas son sha, il ne le suit pas : garder le bloc de l'app sans ligne qui commence par un tiret",
        "osc-fr1/alpha-metabase : Renovate ne releve pas son tool.version, il ne le suit pas : garder le bloc de l'app sans ligne qui commence par un tiret",
      ],
    ],
  );
  // Renovate ne relit la politique qu'ecrite en bloc : en flow, l'automerge
  // retombait sur son defaut sans que rien ne le dise.
  check(
    "une politique que Renovate ne relit pas est refusee",
    validateVariant("flow", fixtureSrc.replace("  policy:\n    minor: auto\n    major: pr\n", "  policy: { minor: pr, major: pr }\n")),
    [
      "flow",
      1,
      [
        "defaults.policy.minor vaut pr, Renovate lit rien : l'ecrire en bloc, une cle par ligne sous policy:",
        "defaults.policy.major vaut pr, Renovate lit rien : l'ecrire en bloc, une cle par ligne sous policy:",
      ],
    ],
  );
  const orphanLock = JSON.parse(lockFixture) as { apps: Record<string, unknown> };
  orphanLock.apps["osc-fr1/disparue-metabase"] = orphanLock.apps["osc-fr1/alpha-metabase"];
  check(
    "une entree de lock orpheline est refusee",
    validateVariant("orpheline", fixtureSrc, JSON.stringify(orphanLock, null, 2)),
    ["orpheline", 1, ["osc-fr1/disparue-metabase : entree de lock sans app dans le manifeste, a retirer par --prune si l'abandon est definitif"]],
  );

  const plan = run(b, "apply.ts", ["--dry-run", ...FLEET, "--out-dir", "../sortie"]);
  check("le plan lit le parc designe", [plan.status, (plan.output.match(/ : deja conforme$/gm) ?? []).length], [0, 3]);
  check("le plan n'ecrit rien, ni ici ni en sortie", [listDir(b.cwd), listDir(b.outDir)], [[], null]);
  check("le plan laisse le lock en l'etat", readFileSync(join(b.fleet, "lock.json"), "utf8"), lockFixture);

  const missingValue = run(b, "apply.ts", ["--dry-run", "--lock"]);
  check("une option sans valeur arrete la commande", [missingValue.status, /--lock attend une valeur/.test(missingValue.output)], [1, true]);

  writeFileSync(join(b.root, "lock-v3.json"), JSON.stringify({ version: 3, generatedAt: null, apps: {} }));
  const v3 = run(b, "apply.ts", ["--dry-run", "--manifest", "../parc/manifest.yaml", "--lock", "../lock-v3.json"]);
  check(
    "un lock trop recent arrete le plan avant tout appel",
    [v3.status, /version 3/.test(v3.output), v3.calls],
    [1, true, []],
  );

  const dryProposal = run(b, "apply.ts", ["--propose-db", "--dry-run", ...FLEET, "--out-dir", "../sortie"], {
    SCALINGO_API_TOKEN: "faux",
  });
  check(
    "--propose-db en plan annonce les montees sans rien ecrire",
    [
      dryProposal.status,
      /alpha-metabase : 16\.15\.0-1 -> 16\.99\.0-1/.test(dryProposal.output),
      /2 montee\(s\) de base a proposer \(plan/.test(dryProposal.output),
      readFileSync(join(b.fleet, "manifest.yaml"), "utf8") === fixtureSrc,
      listDir(b.outDir),
    ],
    [0, true, true, true, null],
  );

  // --propose-db tourne chaque jour avec un acces reel, hors du verrou de la
  // convergence, et seul le manifeste en est commite.
  const nominal = run(b, "apply.ts", ["--propose-db", ...FLEET, "--out-dir", "../sortie"], { SCALINGO_API_TOKEN: "faux" });
  check("le passage reussit", nominal.status, 0);
  if (nominal.status !== 0) console.log(nominal.output);

  const allowedCalls = [
    /^POST https:\/\/auth\.scalingo\.com\/v1\/tokens\/exchange$/,
    /^GET https:\/\/api\.[^/]+\/v1\/apps\/[^/]+\/addons$/,
    /^POST https:\/\/api\.[^/]+\/v1\/apps\/[^/]+\/addons\/[^/]+\/token$/,
    /^GET https:\/\/db-api\.[^/]+\/api\/(databases|database_type_versions)\/[^/]+$/,
  ];
  check("seules les bases sont interrogees", nominal.calls.filter((l) => !allowedCalls.some((re) => re.test(l))), []);

  const queried = nominal.calls.flatMap((l) => {
    const m = /^GET https:\/\/api\.([^/]+)\.scalingo\.com\/v1\/apps\/([^/]+)\/addons$/.exec(l);
    return m ? [`${m[1]}/${m[2]}`] : [];
  });
  check("chaque base pilotee est relevee, et elle seule", queried.sort(), managed);

  check("le lock n'est pas reecrit", readFileSync(join(b.fleet, "lock.json"), "utf8"), lockFixture);
  check("rien n'est ecrit dans le repertoire courant", listDir(b.cwd), []);
  check("le parc ne gagne aucun fichier", listDir(b.fleet), ["lock.json", "manifest.yaml"]);
  check("la proposition est deposee dans --out-dir", listDir(b.outDir), ["db-proposal.json", "pr-body.md", "pr-title.txt"]);
  check(
    "le titre de la pull request nomme les apps entieres",
    readFileSync(join(b.outDir, "pr-title.txt"), "utf8"),
    "Monter 2 bases d'un cran : alpha-metabase, gamma-metabase\n",
  );
  check(
    "le corps liste chaque montee",
    readFileSync(join(b.outDir, "pr-body.md"), "utf8").split("\n").filter((l) => l.startsWith("- `")),
    ["- `alpha-metabase` : 16.15.0-1 vers 16.99.0-1", "- `gamma-metabase` : 17.11.0-1 vers 17.99.0-1"],
  );

  const expectedVersions = Object.fromEntries(
    fixture.apps
      .filter((a) => a.database)
      .map((a) => [appKey(a), a.paused ? versionOf(a) : `${versionOf(a).split(".")[0]}.99.0-1`]),
  );
  // Le remplacement textuel d'autrefois ne reconnaissait que l'indentation du
  // parc d'origine. L'ecriture passe desormais par le document YAML, qui
  // reecrit tout le fichier : seules les versions doivent en sortir changees.
  const changedLines = (before: string, after: string) => {
    const [x, y] = [before.split("\n"), after.split("\n")];
    if (x.length !== y.length) return `${x.length} lignes avant, ${y.length} apres`;
    return x.flatMap((l, i) => (l === y[i] ? [] : [`${l.trim()} => ${y[i].trim()}`]));
  };
  const BUMPS = ["version: 16.15.0-1 => version: 16.99.0-1", "version: 17.11.0-1 => version: 17.99.0-1"];
  check("seules les versions des bases changent", changedLines(fixtureSrc, readFileSync(join(b.fleet, "manifest.yaml"), "utf8")), BUMPS);

  for (const [label, variant, bumps] of [
    ["indente a quatre espaces", indented4, BUMPS],
    ["en liste non indentee", flatList, BUMPS],
    [
      "entre guillemets et commente",
      annotated,
      ['version: "16.15.0-1" # cran courant => version: "16.99.0-1" # cran courant', BUMPS[1]],
    ],
  ] as const) {
    const v = sandbox();
    writeFileSync(join(v.fleet, "manifest.yaml"), variant);
    const out = run(v, "apply.ts", ["--propose-db", ...FLEET, "--out-dir", "../sortie"], { SCALINGO_API_TOKEN: "faux" });
    check(
      `un manifeste ${label} ne change qu'aux versions`,
      [out.status, changedLines(variant, readFileSync(join(v.fleet, "manifest.yaml"), "utf8"))],
      [0, bumps],
    );
  }

  const proposed = parse(readFileSync(join(b.fleet, "manifest.yaml"), "utf8")) as typeof fixture;
  const actualVersions = Object.fromEntries(proposed.apps.filter((a) => a.database).map((a) => [appKey(a), versionOf(a)]));
  check("le manifeste porte la montee des bases actives", actualVersions, expectedVersions);

  // Le manifeste etant desormais en avance sur les bases simulees, ce second
  // passage n'a rien a proposer.
  const nothing = run(b, "apply.ts", ["--propose-db", ...FLEET, "--out-dir", "../sortie"], { SCALINGO_API_TOKEN: "faux" });
  check("une proposition perimee est retiree de --out-dir", [nothing.status, listDir(b.outDir)], [0, []]);

  const inCi = sandbox();
  const defaultOut = run(inCi, "apply.ts", ["--propose-db", ...FLEET], { SCALINGO_API_TOKEN: "faux", RUNNER_TEMP: inCi.outDir });
  check(
    "sans --out-dir, les sorties vont sous $RUNNER_TEMP/scalingo-watcher",
    [defaultOut.status, listDir(join(inCi.outDir, "scalingo-watcher"))],
    [0, ["db-proposal.json", "pr-body.md", "pr-title.txt"]],
  );

  // Un acces casse doit faire echouer le passage, et non se lire comme un parc a
  // jour : le workflow annoncerait alors qu'il n'y a rien a proposer.
  const brokenSandbox = sandbox();
  const outage = run(brokenSandbox, "apply.ts", ["--propose-db", ...FLEET, "--out-dir", "../sortie"], {
    SCALINGO_API_TOKEN: "faux",
    OUTAGE: "1",
  });
  check("une panne d'acces fait echouer le passage", outage.status, 1);
  check("une panne d'acces ne touche pas le manifeste", readFileSync(join(brokenSandbox.fleet, "manifest.yaml"), "utf8"), fixtureSrc);

  const proxy = sandbox();
  const allCallsTo = (calls: string[], host: string) => calls.length > 0 && calls.every((l) => l.split(" ")[1].startsWith(`${host}/`));
  const viaFgp = run(proxy, "apply.ts", ["--propose-db", ...FLEET, "--fgp", join(FIXTURES, "fgp.json")], {
    FGP_KEY: "cle-factice-des-tests",
  });
  check("--fgp est lu : chaque appel part vers le proxy qu'il declare", allCallsTo(viaFgp.calls, "https://fgp.exemple.test"), true);

  const { url: _url, ...withoutUrl } = JSON.parse(readFileSync(join(FIXTURES, "fgp.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(proxy.root, "fgp-sans-url.json"), JSON.stringify(withoutUrl));
  const defaultFgp = run(proxy, "apply.ts", ["--propose-db", ...FLEET, "--fgp", "../fgp-sans-url.json"], {
    FGP_KEY: "cle-factice-des-tests",
  });
  check("sans url dans fgp.json, le proxy par defaut est vise", allCallsTo(defaultFgp.calls, DEFAULT_FGP_URL), true);

  const audit = run(proxy, "audit.ts", ["--fgp", join(FIXTURES, "fgp.json"), "--manifest", "../parc/manifest.yaml"], {
    FGP_KEY: "cle-factice-des-tests",
  });
  check(
    "l'audit lit --fgp",
    [audit.status, audit.output.includes("Acces par le proxy https://fgp.exemple.test")],
    [0, true],
  );

  const listedRegions = (calls: string[]) =>
    calls.flatMap((l) => /^GET https:\/\/api\.([^/]+)\.scalingo\.com\/v1\/apps$/.exec(l)?.slice(1) ?? []);
  const fromManifest = run(proxy, "audit.ts", ["--manifest", "../parc/manifest.yaml"], { SCALINGO_API_TOKEN: "faux" });
  check(
    "l'audit parcourt les regions du manifeste",
    [fromManifest.status, listedRegions(fromManifest.calls)],
    [0, ["osc-fr1", "osc-secnum-fr1"]],
  );
  const fromFlag = run(proxy, "audit.ts", ["--region", "osc-th1", "--region", "osc-fr1"], { SCALINGO_API_TOKEN: "faux" });
  check("--region s'en passe, et se repete", [fromFlag.status, listedRegions(fromFlag.calls)], [0, ["osc-th1", "osc-fr1"]]);
  const inlineRegion = run(proxy, "audit.ts", ["--region=osc-th1"], { SCALINGO_API_TOKEN: "faux" });
  check("--region=valeur est lue comme --region valeur", [inlineRegion.status, listedRegions(inlineRegion.calls)], [0, ["osc-th1"]]);
  const noRegion = run(proxy, "audit.ts", [], { SCALINGO_API_TOKEN: "faux" });
  check(
    "sans manifeste ni --region, l'audit s'arrete avant tout appel",
    [noRegion.status, /preciser --region/.test(noRegion.output), noRegion.calls],
    [1, true, []],
  );
  const hostile = run(proxy, "audit.ts", ["--region", "exemple.test/x"], { SCALINGO_API_TOKEN: "faux" });
  check("une region mal formee est refusee avant tout appel", [hostile.status, hostile.calls], [1, []]);

  const blobs = sandbox();
  copyFileSync(join(FIXTURES, "fgp.json"), join(blobs.fleet, "fgp.json"));
  const BLOBS = ["--manifest", "../parc/manifest.yaml", "--fgp", "../parc/fgp.json", "--out-dir", "../sortie"];
  const BLOBS_ENV = { SCALINGO_API_TOKEN: "faux", FGP_KEY: "cle-factice-des-tests-de-24-caracteres" };
  const generatedOn = (calls: string[]) =>
    [...new Set(calls.flatMap((l) => /^POST (.+)\/api\/generate$/.exec(l)?.slice(1) ?? []))];
  const readFgp = () => JSON.parse(readFileSync(join(blobs.fleet, "fgp.json"), "utf8")) as { url: string; api: Record<string, string> };

  const generation = run(blobs, "fgp-blobs.ts", [...BLOBS, "--url", "https://autre.exemple.test/"], {
    ...BLOBS_ENV,
    GITHUB_REPOSITORY: "exemple/parc",
  });
  check(
    "fgp-blobs genere aupres du proxy de --url et l'ecrit dans le fichier de --fgp",
    [generation.status, generatedOn(generation.calls), readFgp().url, Object.keys(readFgp().api).sort()],
    [0, ["https://autre.exemple.test"], "https://autre.exemple.test", ["osc-fr1", "osc-secnum-fr1"]],
  );
  check(
    "et sauvegarde le precedent dans --out-dir",
    readFileSync(join(blobs.outDir, "fgp.json.bak"), "utf8"),
    readFileSync(join(FIXTURES, "fgp.json"), "utf8"),
  );
  check("fgp-blobs n'ecrit rien dans le repertoire courant", listDir(blobs.cwd), []);
  check(
    "la commande de pose du secret vise $GITHUB_REPOSITORY",
    generation.output.includes("gh secret set FGP_KEY --env production --repo exemple/parc\n"),
    true,
  );

  const regeneration = run(blobs, "fgp-blobs.ts", BLOBS, BLOBS_ENV);
  check(
    "sans --url, le proxy du fgp.json existant est repris",
    [regeneration.status, generatedOn(regeneration.calls), readFgp().url],
    [0, ["https://autre.exemple.test"], "https://autre.exemple.test"],
  );
  check(
    "hors CI et hors depot, la commande laisse le depot a preciser",
    regeneration.output.includes("gh secret set FGP_KEY --env production --repo <owner>/<depot>\n"),
    true,
  );

  const hostileFleet = sandbox();
  writeFileSync(
    join(hostileFleet.fleet, "manifest.yaml"),
    readFileSync(join(FIXTURES, "manifest.yaml"), "utf8").replace(/region: osc-fr1/, "region: exemple.test/x#"),
  );
  const hostileBlobs = run(hostileFleet, "fgp-blobs.ts", ["--manifest", "../parc/manifest.yaml", "--fgp", "../parc/fgp.json", "--out-dir", "../sortie"], BLOBS_ENV);
  check(
    "fgp-blobs refuse un manifeste invalide avant d'envoyer le jeton",
    [hostileBlobs.status, /invalide/.test(hostileBlobs.output), hostileBlobs.calls],
    [1, true, []],
  );

  const cleartext = run(blobs, "fgp-blobs.ts", [...BLOBS, "--url", "http://fgp.exemple.test"], BLOBS_ENV);
  check("un proxy hors https est refuse avant tout appel", [cleartext.status, cleartext.calls], [1, []]);

  const cloned = sandbox();
  execFileSync("git", ["init", "-q"], { cwd: cloned.cwd });
  execFileSync("git", ["remote", "add", "origin", "git@github.com:exemple/depuis-git.git"], { cwd: cloned.cwd });
  const fromRemote = run(cloned, "fgp-blobs.ts", ["--manifest", "../parc/manifest.yaml", "--fgp", "../parc/fgp.json"], BLOBS_ENV);
  check(
    "dans un clone, le depot vient du remote origin",
    [fromRemote.status, fromRemote.output.includes("--repo exemple/depuis-git")],
    [0, true],
  );

  const scoped = sandbox();
  const requests = join(scoped.root, "generate.jsonl");
  const scopedRun = run(scoped, "fgp-blobs.ts", ["--manifest", "../parc/manifest.yaml", "--fgp", "../parc/fgp.json", "--out-dir", "../sortie"], {
    ...BLOBS_ENV,
    GENERATED: requests,
  });
  const sent = new Map(
    readFileSync(requests, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { name: string; scopes: string[] })
      .map((r) => [r.name, r.scopes]),
  );
  const appsNamed = (scopes: string[] = []) =>
    [...new Set(scopes.flatMap((s) => /:\/v1\/apps\/([^/]+)/.exec(s)?.slice(1) ?? []))].sort();
  check(
    "fgp-blobs ne nomme dans chaque blob d'API que les apps du manifeste de sa region",
    [scopedRun.status, appsNamed(sent.get("api osc-fr1")), appsNamed(sent.get("api osc-secnum-fr1"))],
    [0, ["alpha-metabase", "beta-metabase"], ["delta-metabase", "gamma-metabase"]],
  );
  check(
    "l'app en pause du manifeste n'a que des lectures, son blob de base aussi",
    [
      (sent.get("api osc-fr1") ?? []).filter((s) => s.includes("/beta-metabase") && !s.startsWith("GET:")),
      sent.has("sauvegarde beta-metabase"),
      (sent.get("sauvegarde beta-metabase") ?? []).filter((s) => !s.startsWith("GET:")),
    ],
    [[], true, []],
  );
  check(
    "les autres apps gardent l'ecriture sur leur nom seul",
    (sent.get("api osc-fr1") ?? []).filter((s) => !s.startsWith("GET:")),
    ["GET|POST:/v1/apps/alpha-metabase/variables", "PATCH:/v1/apps/alpha-metabase/variables/*", "GET|POST:/v1/apps/alpha-metabase/deployments"],
  );

  const denied = sandbox();
  const deniedEnv = { FGP_KEY: "cle-factice-des-tests", DENIED: "1" };
  const deniedPlan = run(denied, "apply.ts", ["--dry-run", ...FLEET, "--fgp", join(FIXTURES, "fgp.json"), "--out-dir", "../sortie"], deniedEnv);
  check(
    "un refus de scope du proxy pointe la regeneration de fgp.json",
    /refus du proxy sur GET \S+\/v1\/apps\/alpha-metabase : appel hors des scopes de fgp\.json, a regenerer avec fgp-blobs\.ts/.test(deniedPlan.output),
    true,
  );
  const deniedAudit = run(denied, "audit.ts", ["--fgp", join(FIXTURES, "fgp.json"), "--manifest", "../parc/manifest.yaml"], deniedEnv);
  check(
    "l'audit ignore les apps hors manifeste que le proxy refuse, et signale celles du manifeste",
    [
      deniedAudit.status,
      deniedAudit.output.includes("3 app(s) hors du manifeste"),
      /alpha-metabase.*hors des scopes de fgp\.json/.test(deniedAudit.output),
    ],
    [0, true, true],
  );

  console.log("\nApp en pause : lue, jamais ecrite, contre un fetch simule");

  // beta-metabase est en pause dans le parc de test, et son lock la dit conforme.
  // Sur Scalingo, elle tourne autre chose : son proprietaire l'a deployee.
  const PAUSED = "osc-fr1/beta-metabase";
  const REAL_STATE = ["v0.63.20", "c".repeat(40)];
  const WITH_ACCESS = { SCALINGO_API_TOKEN: "faux", REAL: JSON.stringify({ [PAUSED]: { version: REAL_STATE[0], sha: REAL_STATE[1] } }) };
  // L'echange du jeton de compte et le jeton d'addon qui ouvre la lecture
  // d'une base passent par un POST, sans rien ecrire.
  const readOnlyCalls = [
    /^(GET|HEAD) /,
    /^POST https:\/\/auth\.scalingo\.com\/v1\/tokens\/exchange$/,
    /^POST https:\/\/api\.[^/]+\/v1\/apps\/[^/]+\/addons\/[^/]+\/token$/,
  ];
  const writeCalls = (calls: string[]) => calls.filter((l) => !readOnlyCalls.some((re) => re.test(l)));
  const pausedEntry = (b: Sandbox) => {
    const e = loadLock(join(b.fleet, "lock.json")).apps[PAUSED];
    return [e.tool.version, e.source.sha];
  };
  const othersOf = (lockSrc: string) => {
    const { apps } = JSON.parse(lockSrc) as { apps: Record<string, unknown> };
    delete apps[PAUSED];
    return apps;
  };
  const BETA = "https://api.osc-fr1.scalingo.com/v1/apps/beta-metabase";

  const applied = sandbox();
  const applyRun = run(applied, "apply.ts", [...FLEET, "--out-dir", "../sortie"], WITH_ACCESS);
  if (applyRun.status !== 0) console.log(applyRun.output);
  check(
    "une app en pause est relevee : variable, deploiement et base",
    [
      applyRun.status,
      applyRun.calls.includes(`GET ${BETA}/variables`),
      applyRun.calls.some((c) => c.startsWith(`GET ${BETA}/deployments?per_page=`)),
      applyRun.calls.includes("GET https://db-api.osc-fr1.scalingo.com/api/databases/osc-fr1~beta-metabase"),
    ],
    [0, true, true, true],
  );
  check("son entree de lock suit le reel", pausedEntry(applied), REAL_STATE);
  check("aucun appel d'ecriture, ni vers Scalingo ni vers les bases", writeCalls(applyRun.calls), []);
  check("les autres entrees du lock ne bougent pas", othersOf(readFileSync(join(applied.fleet, "lock.json"), "utf8")), othersOf(lockFixture));
  check(
    "l'ecart avec le manifeste est signale, sans action",
    /beta-metabase : en pause, lue sans rien ecrire, etat "running", v0\.63\.20 @ ccccccc\n {4}ecart avec le manifeste \(v0\.63\.18 @ aaaaaaa\), aucune action\n/.test(applyRun.output),
    true,
  );
  check("le decompte la garde en pause", / en pause 1 /.test(applyRun.output), true);
  const dashboard = readFileSync(join(applied.outDir, "incident.md"), "utf8");
  check(
    "le tableau de bord porte la version reelle, en ecart",
    [
      /^\| \[beta-metabase\]\S+ \| \[v0\.63\.20\]\S+ .*\| en pause, en écart \|$/m.test(dashboard),
      /^\| \[beta-metabase\]\S+ \| \[16\.9\.0-1\]\S+ .*\| en pause, relevée \|$/m.test(dashboard),
    ],
    [true, true],
  );
  check("une base en pause ne fait pas d'echeance", /beta-metabase : base en/.test(applyRun.output), false);

  // Le corps portait six legendes qui enumeraient tous les etats possibles a
  // chaque passage, et cinq paragraphes de methode : 28 lignes de prose fixe
  // pour 16 lignes de donnees. Le vocabulaire vit desormais dans FEATURES.md.
  const vocabulaire = /\[Vocabulaire des états et méthode des relevés\]\(https:\/\/github\.com\/[^/]+\/[^/)]+\/blob\/v\d+\.\d+\.\d+\/FEATURES\.md#10-tableau-de-bord\)/;
  check(
    "le corps renvoie au vocabulaire plutot que de le reciter",
    [/\*\*État\*\* :/.test(dashboard), vocabulaire.test(dashboard)],
    [false, true],
  );
  // Les notifications ne portent que ce qui suit le marqueur : un lien pose
  // apres lui partirait dans chaque message Teams, et serait tout le message
  // d'un parc sain.
  check(
    "le lien reste avant le marqueur d'etat",
    dashboard.indexOf("FEATURES.md#10-tableau-de-bord") < dashboard.indexOf("<!-- etat:"),
    true,
  );
  check(
    "la section que le lien vise existe",
    /^## 10\. Tableau de bord$/m.test(readFileSync(join(import.meta.dirname, "..", "FEATURES.md"), "utf8")),
    true,
  );

  const plannedPaused = sandbox();
  const planRun = run(plannedPaused, "apply.ts", ["--dry-run", ...FLEET], WITH_ACCESS);
  check(
    "en plan, elle est lue et l'ecart annonce, sans rien ecrire",
    [planRun.status, /ecart avec le manifeste/.test(planRun.output), writeCalls(planRun.calls), readFileSync(join(plannedPaused.fleet, "lock.json"), "utf8") === lockFixture],
    [0, true, [], true],
  );
  const offlinePlan = run(sandbox(), "apply.ts", ["--dry-run", ...FLEET]);
  check(
    "sans acces, le plan le dit et ne l'appelle pas",
    [offlinePlan.status, /beta-metabase : en pause, non relevee faute d'acces/.test(offlinePlan.output), offlinePlan.calls.filter((l) => l.includes("beta-metabase"))],
    [0, true, []],
  );

  const reconciled = sandbox();
  const reconcileRun = run(reconciled, "apply.ts", ["--reconcile", ...FLEET, "--out-dir", "../sortie"], WITH_ACCESS);
  check(
    "--reconcile la releve une seule fois, sans rien ecrire",
    [
      reconcileRun.status,
      pausedEntry(reconciled),
      reconcileRun.calls.filter((l) => l === `GET ${BETA}/variables`).length,
      /a bouge hors du watcher, le lock disait v0\.63\.18 @ aaaaaaa/.test(reconcileRun.output),
      /Aucune derive\./.test(reconcileRun.output),
      /Aucune derive hors des apps en pause\. 1 app\(s\) en pause, relevee\(s\) dans l'application\./.test(reconcileRun.output),
      writeCalls(reconcileRun.calls),
    ],
    [0, REAL_STATE, 1, true, false, true, []],
  );

  // Le meme ecart, sans la pause, part dans l'application : c'est bien elle qui
  // retient. Il s'y fait refuser, le reel etant plus recent que le manifeste,
  // ce qui est l'objet du controle de descente de version teste plus bas.
  const unpaused = sandbox();
  writeFileSync(join(unpaused.fleet, "manifest.yaml"), fixtureSrc.replace("    paused: true\n", ""));
  const unpausedPlan = run(unpaused, "apply.ts", ["--reconcile", "--dry-run", ...FLEET], WITH_ACCESS);
  check(
    "sans la pause, le meme ecart part dans l'application",
    [
      unpausedPlan.status,
      /beta-metabase : outil v0\.63\.20 -> v0\.63\.18, source main ccccccc -> aaaaaaa/.test(unpausedPlan.output),
      /beta-metabase : en pause/.test(unpausedPlan.output),
    ],
    [0, true, false],
  );

  const adopted = sandbox();
  const adoptRun = run(adopted, "apply.ts", ["--adopt", ...FLEET, "--app", "beta"], WITH_ACCESS);
  check("--adopt la releve comme les autres", [adoptRun.status, pausedEntry(adopted), writeCalls(adoptRun.calls)], [0, REAL_STATE, []]);

  const pruned = sandbox();
  const pruneRun = run(pruned, "apply.ts", ["--prune", ...FLEET]);
  check(
    "--prune garde son entree, l'app restant declaree",
    [pruneRun.status, readFileSync(join(pruned.fleet, "lock.json"), "utf8") === lockFixture, pruneRun.calls],
    [0, true, []],
  );

  console.log("\nDescente de version refusee, contre un fetch simule");

  // Le 2026-10-30 : une app pilote montee a la main en v0.64 avant que le
  // manifeste ne suive. La reconciliation suivante l'aurait redescendue en
  // v0.63 sur une base portant deja les migrations de la 064, que l'ancien
  // binaire refuse de demarrer. Seule une fusion dans la fenetre l'a evite.
  const AHEAD = "osc-fr1/alpha-metabase";
  const descente = (args: string[], status = "success") => {
    const b = sandbox();
    const out = run(b, "apply.ts", ["--reconcile", ...args, ...FLEET, "--out-dir", "../sortie"], {
      SCALINGO_API_TOKEN: "faux",
      REAL: JSON.stringify({ [AHEAD]: { version: "v0.64.4.2", sha: "a".repeat(40), status } }),
    });
    if (out.status !== 0) console.log(out.output);
    return {
      status: out.status,
      refusee: /DESCENTE DE VERSION : METABASE_VERSION porte v0\.64\.4\.2, le manifeste demande v0\.63\.18/.test(out.output),
      ecrit: writeCalls(out.calls),
    };
  };

  check("une cible anterieure a ce qui tourne est refusee", descente([]), { status: 0, refusee: true, ecrit: [] });
  check("le plan la refuse aussi, au lieu de l'annoncer", descente(["--dry-run"]), { status: 0, refusee: true, ecrit: [] });
  // Apres un deploiement rate, la variable porte la nouvelle version sans que le
  // binaire ait change : refuser le retour en arriere serait refuser la seule
  // reaction sensee.
  check(
    "apres un deploiement rate, le retour en arriere reste possible",
    descente(["--dry-run"], "build-error"),
    { status: 0, refusee: false, ecrit: [] },
  );
  check(
    "--force l'assume, la base restant a restaurer a la main",
    descente(["--dry-run", "--force", "--app", "alpha"]),
    { status: 0, refusee: false, ecrit: [] },
  );

  console.log("\nQuarantaine levee sur preuve, contre un fetch simule");

  // Le job de reconciliation du parc tourne a l'heure. Sur echec, le releve
  // lisait la cible comme atteinte, effacait la quarantaine, et la meme cible
  // repartait au passage suivant avec une sauvegarde fraiche, indefiniment.
  const QUARANTINED = "osc-fr1/alpha-metabase";
  const CIBLE = { sha: "a".repeat(40), version: "v0.63.18" };
  // Le deploiement juge est un build rate anterieur, pas le dernier deploiement
  // que releve le fetch simule, sauf a le dire.
  const lockEnQuarantaine = (sha = CIBLE.sha, deploymentId = "dep-rate") => {
    const l = JSON.parse(lockFixture) as { apps: Record<string, Record<string, unknown>> };
    l.apps[QUARANTINED].source = { repo: "exemple/metabase-scalingo", sha };
    l.apps[QUARANTINED].backup = { id: "bkp-42", at: "2026-10-29T09:00:00.000Z" };
    l.apps[QUARANTINED].quarantine = {
      target: CIBLE,
      reason: "build-error",
      at: "2026-10-29T10:00:00.000Z",
      deploymentId,
    };
    return JSON.stringify(l, null, 2) + "\n";
  };
  const apresReleve = (status: string, sha = CIBLE.sha, lockSha?: string, judged?: string) => {
    const b = sandbox();
    writeFileSync(join(b.fleet, "lock.json"), lockEnQuarantaine(lockSha, judged));
    const out = run(b, "apply.ts", ["--reconcile", ...FLEET, "--out-dir", "../sortie"], {
      SCALINGO_API_TOKEN: "faux",
      REAL: JSON.stringify({ [QUARANTINED]: { version: CIBLE.version, sha, status } }),
    });
    if (out.status !== 0) console.log(out.output);
    const entry = loadLock(join(b.fleet, "lock.json")).apps[QUARANTINED];
    return {
      status: out.status,
      quarantaine: Boolean(entry.quarantine),
      ignoree: /alpha-metabase : en quarantaine sur cette cible/.test(out.output),
      deploiement: out.calls.some((l) => /^POST \S+\/deployments$/.test(l)),
      sauvegarde: entry.backup?.id ?? null,
    };
  };

  check("un deploiement rate sur la cible ne leve pas la quarantaine", apresReleve("build-error"), {
    status: 0,
    quarantaine: true,
    ignoree: true,
    deploiement: false,
    sauvegarde: "bkp-42",
  });
  // Elle doit tomber des que la cible est atteinte, quel qu'en soit le moyen :
  // sinon une app montee a la main resterait gelee pour toujours. La preuve
  // reste le statut rendu par Scalingo, que la fenetre de garde ne rejoue pas au
  // releve : un deploiement fait hors du watcher est cru sur sa parole.
  check("un deploiement reussi sur la cible la leve", apresReleve("success"), {
    status: 0,
    quarantaine: false,
    ignoree: false,
    deploiement: false,
    sauvegarde: "bkp-42",
  });
  // git_ref qui n'est pas un sha, ce que rend un deploiement declenche depuis le
  // dashboard : le repli prenait le sha du manifeste, donc l'egalite cherchee,
  // et levait la quarantaine sans avoir rien constate.
  // Le 2026-11-04 : le deploiement que la fenetre de garde refuse, Scalingo le
  // dit `success`. Le releve horaire levait donc la quarantaine d'une app en
  // boucle de crash, et le passage suivant la disait conforme.
  check(
    "le deploiement meme que la fenetre a refuse ne leve pas la quarantaine",
    apresReleve("success", CIBLE.sha, undefined, "dep-alpha-metabase"),
    { status: 0, quarantaine: true, ignoree: true, deploiement: false, sauvegarde: "bkp-42" },
  );
  check("un git_ref illisible ne fabrique plus l'egalite de sha", apresReleve("success", "main", "c".repeat(40)), {
    status: 0,
    quarantaine: true,
    ignoree: true,
    deploiement: false,
    sauvegarde: "bkp-42",
  });

  console.log("\nFenetre de garde apres deploiement, contre un fetch simule");

  // Le 2026-10-30 : Scalingo a conclu reussi un deploiement dont Metabase
  // migrait encore sa base, et le succes n'a pu etre etabli qu'en lisant les
  // journaux applicatifs. La fenetre existe pour que le feu vert de l'eclaireur
  // dise quelque chose.
  const DELTA = "osc-secnum-fr1/delta-metabase";
  // delta-metabase est la derniere app du gabarit, et la seule sans base ni
  // sauvegarde : son deploiement se joue en quelques appels.
  const bumped = (() => {
    const was = "version: v0.63.18";
    const at = fixtureSrc.lastIndexOf(was);
    return `${fixtureSrc.slice(0, at)}version: v0.63.19${fixtureSrc.slice(at + was.length)}`;
  })();
  const withSettle = bumped.replace("    backup: not-available\n", "    backup: not-available\n    settle:\n      window: 1\n");

  const deploiement = (manifestSrc: string, env: Record<string, string> = {}) => {
    const b = sandbox();
    writeFileSync(join(b.fleet, "manifest.yaml"), manifestSrc);
    const out = run(b, "apply.ts", [...FLEET, "--app", "delta", "--out-dir", "../sortie"], {
      SCALINGO_API_TOKEN: "faux",
      REAL: JSON.stringify({ [DELTA]: { version: "v0.63.18", sha: "a".repeat(40) } }),
      ...env,
    });
    const entry = loadLock(join(b.fleet, "lock.json")).apps[DELTA];
    return {
      status: out.status,
      version: entry.tool.version,
      quarantaine: entry.quarantine?.reason ?? null,
      releves: out.calls.filter((l) => /\/events\?/.test(l)).length,
      conteneurs: out.calls.filter((l) => l.endsWith("/ps")).length,
      vague: /Echec sur l'eclaireur/.test(out.output),
    };
  };
  const withoutWait = bumped.replace("    backup: not-available\n", "    backup: not-available\n    settle:\n      window: 0\n");

  // Une fenetre nulle retire l'attente, pas le controle : l'etat des
  // conteneurs reste lu. Chaque route est aussi lue une fois avant le
  // deploiement, pour qu'un scope manquant arrete tout avant la moindre
  // ecriture. La fenetre par defaut est couverte par settleOf, ses deux minutes
  // ne tenant pas dans le delai d'un test. Le deploiement simule a fini bien
  // avant le passage : la garde se lit d'un coup, apres coup.
  check("une fenetre nulle conclut encore sur l'etat des conteneurs", deploiement(withoutWait), {
    status: 0,
    version: "v0.63.19",
    quarantaine: null,
    releves: 2,
    conteneurs: 2,
    vague: false,
  });
  check("une fenetre que rien ne trouble conclut au succes", deploiement(withSettle), {
    status: 0,
    version: "v0.63.19",
    quarantaine: null,
    releves: 2,
    conteneurs: 2,
    vague: false,
  });
  // Le lock ne doit pas porter la nouvelle version, et la vague doit s'arreter
  // la : c'est tout l'objet du defaut.
  check("un redemarrage en erreur pendant la fenetre met en quarantaine", deploiement(withSettle, { CRASH: "1" }), {
    status: 1,
    version: "v0.63.18",
    quarantaine: "redemarrage en erreur pendant la fenetre de garde (restart)",
    releves: 2,
    conteneurs: 1,
    vague: true,
  });
  // Relue apres coup, la garde ne compte que la fenetre et le delai de
  // demarrage qui la suit : une panne du lendemain n'est pas celle du
  // deploiement.
  check("un redemarrage bien apres la fenetre n'est pas impute au deploiement", deploiement(withSettle, { CRASH_LATE: "1" }), {
    status: 0,
    version: "v0.63.19",
    quarantaine: null,
    releves: 2,
    conteneurs: 2,
    vague: false,
  });
  // La relecture du statut en fin de fenetre attrape ce que les evenements ont
  // pu rater, mais seulement sur un statut qui dit quelque chose.
  check("une app eteinte au bout de la fenetre aussi", deploiement(withSettle, { STOPPED: "1" }), {
    status: 1,
    version: "v0.63.18",
    quarantaine: 'app "stopped" au bout de la fenetre de garde',
    releves: 2,
    conteneurs: 1,
    vague: true,
  });
  // Le 2026-11-04 : maestro-metabase deploye en `success`, puis Metabase en
  // boucle de crash, et le resume disait 11 deployees, 0 echec. L'app se lit
  // `running` tant qu'un conteneur tourne : c'est le conteneur qui le dit.
  check("un conteneur tombe apres un deploiement reussi met en quarantaine", deploiement(withSettle, { CONTAINER: "crashed" }), {
    status: 1,
    version: "v0.63.18",
    quarantaine: 'conteneur web-1 "crashed" apres le deploiement',
    releves: 2,
    conteneurs: 2,
    vague: true,
  });
  check("meme avec une fenetre nulle", deploiement(withoutWait, { CONTAINER: "crashed" }), {
    status: 1,
    version: "v0.63.18",
    quarantaine: 'conteneur web-1 "crashed" apres le deploiement',
    releves: 2,
    conteneurs: 2,
    vague: true,
  });
  // Un conteneur qui demarre encore laisse attendre, mais la boucle de crash se
  // voit dans les evenements sans attendre le delai de demarrage.
  check(
    "un conteneur qui redemarre en boucle est vu par ses evenements",
    deploiement(withoutWait, { CONTAINER: "booting", CRASH: "1" }),
    {
      status: 1,
      version: "v0.63.18",
      quarantaine: "redemarrage en erreur pendant la fenetre de garde (restart)",
      releves: 2,
      conteneurs: 1,
      vague: true,
    },
  );
  // Le delai de demarrage court depuis la fin de la fenetre, pas depuis le
  // passage qui la relit : passe ce delai, un conteneur qui ne tourne pas
  // condamne le deploiement.
  check("un conteneur encore au demarrage apres le delai met en quarantaine", deploiement(withoutWait, { CONTAINER: "booting" }), {
    status: 1,
    version: "v0.63.18",
    quarantaine: 'conteneurs non demarres au bout de 5 min (web-1 "booting")',
    releves: 2,
    conteneurs: 2,
    vague: true,
  });

  // Un fgp.json sans les routes de la fenetre laissait deployer, puis
  // interrompait : la cible tournait sans controle, et le releve la consignait.
  {
    const b = sandbox();
    writeFileSync(join(b.fleet, "manifest.yaml"), bumped);
    const out = run(b, "apply.ts", [...FLEET, "--app", "delta", "--out-dir", "../sortie"], {
      SCALINGO_API_TOKEN: "faux",
      REAL: JSON.stringify({ [DELTA]: { version: "v0.63.18", sha: "a".repeat(40) } }),
      PS_DENIED: "1",
    });
    check(
      "une route de la fenetre illisible arrete avant toute ecriture",
      [
        out.calls.filter((l) => /^(POST|PATCH) \S+\/(variables|deployments|backups)(\/|$)/.test(l)),
        loadLock(join(b.fleet, "lock.json")).apps[DELTA].tool.version,
        /INTERROMPU/.test(out.output),
      ],
      [[], "v0.63.18", true],
    );
  }

  console.log("\nDeploiement asynchrone, contre un fetch simule");

  // Chaque passage --async lance ce qu'il peut, consigne l'etat en vol dans le
  // lock et rend la main. Le passage suivant relit, conclut et enchaine.
  {
    const ALPHA = "osc-fr1/alpha-metabase";
    const real = { [DELTA]: { version: "v0.63.18", sha: "a".repeat(40) }, [ALPHA]: { version: "v0.63.18", sha: "a".repeat(40) } };
    const bumpedAlpha = fixtureSrc.replace("version: v0.63.18", "version: v0.63.19");
    const async = (b: Sandbox, args: string[], env: Record<string, string> = {}) => {
      // Le rapport d'un passage precedent ne doit pas passer pour celui-ci.
      rmSync(join(b.outDir, "incident.md"), { force: true });
      const out = run(b, "apply.ts", ["--async", ...args, ...FLEET, "--out-dir", "../sortie"], {
        SCALINGO_API_TOKEN: "faux",
        REAL: JSON.stringify(real),
        ...env,
      });
      const lock = loadLock(join(b.fleet, "lock.json")) as ReturnType<typeof loadLock> & { rollout?: unknown };
      const incident = join(b.outDir, "incident.md");
      return {
        out,
        lock,
        writes: out.calls.filter((l) => /^(POST|PATCH) \S+\/(variables|deployments|backups)(\/|$)/.test(l)),
        report: existsSync(incident) ? readFileSync(incident, "utf8") : null,
      };
    };
    const flightOf = (lock: ReturnType<typeof loadLock>, key: string) =>
      (lock.apps[key] as { inflight?: { step: string } }).inflight ?? null;

    const b = sandbox();
    writeFileSync(join(b.fleet, "manifest.yaml"), bumped);
    const first = async(b, ["--app", "delta"]);
    check(
      "un passage --async lance le deploiement et rend la main sans le conclure",
      [first.out.status, first.writes.map((l) => l.replace(/ \S+\/v1\/apps\/[^/]+/, " ")), flightOf(first.lock, DELTA)?.step, first.lock.apps[DELTA].tool.version],
      [0, ["PATCH /variables/var-1", "POST /deployments"], "deploy", "v0.63.18"],
    );
    check("le lock passe en version 2 et porte le deploiement en cours", [first.lock.version, first.lock.rollout !== null], [2, true]);
    check(
      "le tableau de bord dit ce qui est en vol, hors du marqueur",
      [/## Déploiement en cours/.test(first.report ?? ""), (first.report ?? "").indexOf("Déploiement en cours") < (first.report ?? "").indexOf("<!-- etat:")],
      [true, true],
    );

    const second = async(b, ["--resume"]);
    check(
      "la reprise conclut, sans rien relancer, et referme le deploiement",
      [second.out.status, second.writes, flightOf(second.lock, DELTA), second.lock.apps[DELTA].tool.version, second.lock.rollout ?? null, /Deploiement termine/.test(second.out.output)],
      [0, [], null, "v0.63.19", null, true],
    );
    // Au repos, le lock reste lisible par un moteur en version 1 : un retour
    // arriere de l'outil, ou un appelant epingle plus bas, continuent de marcher.
    check(
      "refermé, le lock repasse en version 1, sans cle de deploiement",
      [second.lock.version, "rollout" in JSON.parse(readFileSync(join(b.fleet, "lock.json"), "utf8"))],
      [1, false],
    );
    check(
      "a la fermeture, la reprise reecrit le tableau de bord sans la section en cours",
      [second.report !== null, /Déploiement en cours/.test(second.report ?? "")],
      [true, false],
    );

    // Le plan ne fait rien avancer : il doit dire qu'une app est en vol, et non
    // annoncer comme a faire un deploiement deja parti.
    {
      const p = sandbox();
      writeFileSync(join(p.fleet, "manifest.yaml"), bumped);
      async(p, ["--app", "delta"]);
      const plan = run(p, "apply.ts", ["--dry-run", ...FLEET, "--out-dir", "../sortie"], { SCALINGO_API_TOKEN: "faux", REAL: JSON.stringify(real) });
      check(
        "le plan dit qu'une app est en vol au lieu de la replanifier",
        [plan.status, /delta-metabase : deploiement en cours depuis .*, conclue par un passage suivant/.test(plan.output), /outil v0\.63\.18 -> v0\.63\.19/.test(plan.output)],
        [0, true, false],
      );
    }

    // Une reprise n'ouvre jamais de deploiement : un eclaireur en echec ne se
    // rejoue sur l'app suivante qu'au passage ordinaire d'apres.
    const idle = sandbox();
    writeFileSync(join(idle.fleet, "manifest.yaml"), bumped);
    const lone = async(idle, ["--resume"]);
    check(
      "une reprise sans deploiement ouvert n'ecrit rien, pas meme le tableau de bord",
      [lone.out.status, lone.writes, lone.report, readFileSync(join(idle.fleet, "lock.json"), "utf8") === lockFixture],
      [0, [], null, true],
    );

    // La sauvegarde est demandee puis relue au passage suivant, jamais attendue.
    const bk = sandbox();
    writeFileSync(join(bk.fleet, "manifest.yaml"), bumpedAlpha);
    const bk1 = async(bk, ["--app", "alpha"]);
    const bk2 = async(bk, ["--resume"]);
    const bk3 = async(bk, ["--resume"]);
    check(
      "sauvegarde, puis deploiement, puis verdict, un passage chacun",
      [
        [bk1.out.status, flightOf(bk1.lock, ALPHA)?.step, bk1.writes.some((l) => l.endsWith("/backups")), bk1.writes.some((l) => l.endsWith("/deployments"))],
        [bk2.out.status, flightOf(bk2.lock, ALPHA)?.step, bk2.writes.some((l) => l.endsWith("/deployments"))],
        [bk3.out.status, flightOf(bk3.lock, ALPHA), bk3.lock.apps[ALPHA].tool.version, bk3.lock.apps[ALPHA].backup?.id],
      ],
      [
        [0, "backup", true, false],
        [0, "deploy", true],
        [0, null, "v0.63.19", "bkp-neuve"],
      ],
    );

    // Le 2026-11-18, des sauvegardes sont restees pres de deux heures en
    // `scheduled` : en --async, les attendre ne coute plus rien, jusqu'a la borne.
    const stuck = sandbox();
    writeFileSync(join(stuck.fleet, "manifest.yaml"), bumpedAlpha);
    async(stuck, ["--app", "alpha"], { BACKUP_STATUS: "scheduled" });
    const waiting = async(stuck, ["--resume"], { BACKUP_STATUS: "scheduled" });
    check(
      "une sauvegarde bloquee laisse l'app en vol sans interruption",
      [waiting.out.status, flightOf(waiting.lock, ALPHA)?.step, /INTERROMPU/.test(waiting.out.output)],
      [0, "backup", false],
    );
    const aged = JSON.parse(readFileSync(join(stuck.fleet, "lock.json"), "utf8"));
    aged.apps[ALPHA].inflight.since = new Date(Date.now() - 7 * 3600_000).toISOString();
    writeFileSync(join(stuck.fleet, "lock.json"), JSON.stringify(aged, null, 2));
    const expired = async(stuck, ["--resume"], { BACKUP_STATUS: "scheduled" });
    check(
      "passee la borne, elle interrompt l'app sans la mettre en quarantaine",
      [expired.out.status, flightOf(expired.lock, ALPHA), expired.lock.apps[ALPHA].quarantine, /INTERROMPU : sauvegarde bkp-neuve non conclue/.test(expired.out.output), expired.lock.rollout ?? null],
      [1, null, null, true, null],
    );

    // Tant que rien n'est ecrit sur l'app, le manifeste reprend la main.
    const editedAfter = (label: string, edit: (src: string) => string) => {
      const x = sandbox();
      writeFileSync(join(x.fleet, "manifest.yaml"), bumpedAlpha);
      async(x, ["--app", "alpha"], { BACKUP_STATUS: "scheduled" });
      writeFileSync(join(x.fleet, "manifest.yaml"), edit(bumpedAlpha));
      const after = async(x, ["--resume"]);
      return [label, after.out.status, after.writes, flightOf(after.lock, ALPHA), after.lock.apps[ALPHA].tool.version, /abandonnee avant toute ecriture/.test(after.out.output)];
    };
    check(
      "une app mise en pause pendant sa sauvegarde n'est pas deployee",
      editedAfter("pause", (src) => src.replace("  - app: alpha-metabase\n    region: osc-fr1\n", "  - app: alpha-metabase\n    region: osc-fr1\n    paused: true\n")),
      ["pause", 0, [], null, "v0.63.18", true],
    );
    check(
      "une cible retiree du manifeste pendant la sauvegarde n'est pas deployee",
      editedAfter("retour", () => fixtureSrc),
      ["retour", 0, [], null, "v0.63.18", true],
    );

    // La borne est celle du passage qui a lance : un passage enchaine ne coupe
    // pas a trente minutes une sauvegarde lancee en --async, et ne l'attend pas
    // non plus des heures.
    {
      const x = sandbox();
      writeFileSync(join(x.fleet, "manifest.yaml"), bumpedAlpha);
      async(x, ["--app", "alpha"], { BACKUP_STATUS: "scheduled" });
      const held = JSON.parse(readFileSync(join(x.fleet, "lock.json"), "utf8"));
      held.apps[ALPHA].inflight.since = new Date(Date.now() - 45 * 60_000).toISOString();
      writeFileSync(join(x.fleet, "lock.json"), JSON.stringify(held, null, 2));
      const started = Date.now();
      const chained = run(x, "apply.ts", ["--resume", ...FLEET, "--out-dir", "../sortie"], {
        SCALINGO_API_TOKEN: "faux",
        REAL: JSON.stringify(real),
        BACKUP_STATUS: "scheduled",
      });
      check(
        "un passage enchaine laisse a sa borne une sauvegarde lancee en --async",
        [chained.status, flightOf(loadLock(join(x.fleet, "lock.json")), ALPHA)?.step, /INTERROMPU/.test(chained.output), Date.now() - started < 30_000],
        [0, "backup", false, true],
      );
    }

    // Une reprise ne lance pas une cible apparue apres l'ouverture : son
    // eclaireur, c'est un passage ordinaire qui le designe.
    {
      const x = sandbox();
      writeFileSync(join(x.fleet, "manifest.yaml"), bumpedAlpha);
      async(x, []);
      writeFileSync(join(x.fleet, "manifest.yaml"), bumpedAlpha.replace(/version: v0\.63\.18(\n\s*$)/, "version: v0.63.19$1").replace(/(delta-metabase[\s\S]*?version: )v0\.63\.18/, "$1v0.63.19"));
      async(x, ["--resume"]);
      const third = async(x, ["--resume"]);
      check(
        "une reprise ne lance pas une cible apparue depuis l'ouverture",
        [third.out.status, third.lock.apps[ALPHA].tool.version, third.writes.some((l) => l.includes("delta-metabase")), /la suite attend le prochain passage ordinaire/.test(third.out.output)],
        [0, "v0.63.19", false, true],
      );
    }

    // L'eclaireur d'un nouveau deploiement attend que plus rien ne soit en vol.
    {
      const x = sandbox();
      writeFileSync(join(x.fleet, "manifest.yaml"), bumpedAlpha);
      async(x, ["--app", "alpha"], { BACKUP_STATUS: "scheduled" });
      writeFileSync(join(x.fleet, "manifest.yaml"), bumpedAlpha.replace(/(delta-metabase[\s\S]*?version: )v0\.63\.18/, "$1v0.63.19"));
      const other = async(x, ["--app", "delta"], { BACKUP_STATUS: "scheduled" });
      check(
        "l'eclaireur d'un nouveau deploiement attend les operations encore en vol",
        [other.out.status, other.writes, flightOf(other.lock, ALPHA)?.step, flightOf(other.lock, DELTA)],
        [0, [], "backup", null],
      );
    }

    // Une ecriture ratee ne se rejoue pas comme une lecture : un POST accepte
    // dont la reponse s'est perdue empilerait un deploiement par passage.
    {
      const x = sandbox();
      writeFileSync(join(x.fleet, "manifest.yaml"), bumpedAlpha);
      async(x, ["--app", "alpha"]);
      const lost = async(x, ["--resume"], { DEPLOY_POST_FAIL: "1" });
      check(
        "un deploiement demande sans reponse interrompt l'app au lieu d'etre redemande",
        [lost.out.status, flightOf(lost.lock, ALPHA), /INTERROMPU/.test(lost.out.output)],
        [1, null, true],
      );
    }

    // Faute de ping, le cron conclut parfois des heures apres le build. Une
    // lecture ratee ne doit pas alors perdre le verdict : le build est fini, et
    // attendre un passage de plus ne coute rien en --async.
    {
      const x = sandbox();
      writeFileSync(join(x.fleet, "manifest.yaml"), bumped);
      async(x, ["--app", "delta"]);
      const held = JSON.parse(readFileSync(join(x.fleet, "lock.json"), "utf8"));
      held.apps[DELTA].inflight.since = new Date(Date.now() - 3 * 3600_000).toISOString();
      writeFileSync(join(x.fleet, "lock.json"), JSON.stringify(held, null, 2));
      const late = async(x, ["--resume"], { FINISHED_AGO: "170", EVENTS_FAIL: "1" });
      check(
        "une lecture ratee a la conclusion tardive laisse l'app en vol",
        [late.out.status, flightOf(late.lock, DELTA)?.step, /INTERROMPU/.test(late.out.output), /lecture impossible, l'app reste en vol/.test(late.out.output)],
        [0, "deploy", false, true],
      );
    }

    // Une interruption constatee par une reprise qui ne referme pas atteint le
    // tableau de bord a la fermeture, avec ses notifications.
    {
      const x = sandbox();
      const both = bumpedAlpha.replace(/(delta-metabase[\s\S]*?version: )v0\.63\.18/, "$1v0.63.19");
      writeFileSync(join(x.fleet, "manifest.yaml"), both);
      async(x, [], { BACKUP_STATUS: "scheduled" });
      const held = JSON.parse(readFileSync(join(x.fleet, "lock.json"), "utf8"));
      held.apps[ALPHA].inflight.since = new Date(Date.now() - 7 * 3600_000).toISOString();
      writeFileSync(join(x.fleet, "lock.json"), JSON.stringify(held, null, 2));
      const cut = async(x, ["--resume"], { BACKUP_STATUS: "scheduled" });
      const closing = async(x, ["--resume"]);
      check(
        "une interruption vue en reprise figure au tableau de bord a la fermeture",
        [cut.out.status, cut.report, closing.lock.rollout ?? null, /alpha-metabase\*\* : interrompu : sauvegarde bkp-neuve non conclue/.test(closing.report ?? "")],
        [1, null, null, true],
      );
    }

    // Un build pas encore conclu laisse l'app en vol, sans rien relancer.
    const slow = sandbox();
    writeFileSync(join(slow.fleet, "manifest.yaml"), bumped);
    async(slow, ["--app", "delta"]);
    const building = async(slow, ["--resume"], { DEPLOY_STATUS: "building" });
    check(
      "un build en cours laisse l'app en vol",
      [building.out.status, flightOf(building.lock, DELTA)?.step, building.writes],
      [0, "deploy", []],
    );

    // Un passage parti d'un lock perime ne sait pas qu'un deploiement tourne
    // deja. Scalingo le sait, et rien n'est lance par-dessus.
    const busy = sandbox();
    writeFileSync(join(busy.fleet, "manifest.yaml"), bumped);
    const crowded = async(busy, ["--app", "delta"], { REAL: JSON.stringify({ ...real, [DELTA]: { ...real[DELTA], status: "building" } }) });
    check(
      "un deploiement deja en cours sur Scalingo n'est pas doublonne",
      [crowded.out.status, crowded.writes, flightOf(crowded.lock, DELTA), /deja en cours sur Scalingo/.test(crowded.out.output)],
      [0, [], null, true],
    );

    // Le releve ecraserait l'etat en vol : il passe son tour sur ces apps.
    const rel = sandbox();
    writeFileSync(join(rel.fleet, "manifest.yaml"), bumped);
    async(rel, ["--app", "delta"]);
    const relOut = run(rel, "apply.ts", ["--reconcile", "--async", ...FLEET, "--out-dir", "../sortie"], {
      SCALINGO_API_TOKEN: "faux",
      REAL: JSON.stringify(real),
      DEPLOY_STATUS: "building",
    });
    const relLock = loadLock(join(rel.fleet, "lock.json"));
    check(
      "le releve ne touche pas une app en vol",
      [relOut.status, /en vol, releve differe/.test(relOut.output), flightOf(relLock, DELTA)?.step],
      [0, true, "deploy"],
    );
  }

  console.log("\nBuildpack retire, contre un fetch simule");

  // Les gardes de branche n'attrapent qu'une declaration incoherente avec
  // elle-meme. Une branche et un sha d'accord sur un commit dont le
  // `.buildpacks` a perdu l'oauth2-proxy devant l'outil les passent tous les
  // deux, et rien du statut du deploiement ne le signalerait.
  const JVM = "https://github.com/Scalingo/buildpack-jvm-common.git";
  const MB = "https://github.com/Scalingo/metabase-buildpack";
  const PROXY = "https://github.com/betagouv/oauth2-proxy-buildpack.git";
  const EN_SERVICE = "a".repeat(40);
  const VISE = "c".repeat(40);
  const MB_REPO = "Scalingo/metabase-buildpack";
  const PROXY_REPO = "betagouv/oauth2-proxy-buildpack";

  // Le journal de build et le `.buildpacks` ecrivent la meme forme d'URL : les
  // deux releves ne se comparent que lus par le meme parseur.
  check("une entree de .buildpacks se lit comme une ligne de journal", parseBuildpackRef(PROXY), {
    repo: PROXY_REPO,
    ref: null,
  });
  check("un #ref est retenu", parseBuildpackRef(`${MB}#v2`), { repo: MB_REPO, ref: "v2" });

  const EN_PLACE = [{ repo: MB_REPO }, { repo: PROXY_REPO }];
  const DEUX = [MB_REPO, PROXY_REPO];
  check("un buildpack que le commit vise ne declare plus est nomme", buildpacksDropped(EN_PLACE, DEUX, [MB_REPO]), [PROXY_REPO]);
  // Le pilote designe par BUILDPACK_URL ne figure a aucun `.buildpacks` : le
  // prochain build le rechargera de la meme facon, donc il ne disparait pas.
  check(
    "un buildpack qu'aucun des deux fichiers ne nomme n'est pas une disparition",
    buildpacksDropped([{ repo: "Scalingo/multi-buildpack" }, ...EN_PLACE], DEUX, DEUX),
    [],
  );
  // GitHub injoignable, ou depot sans `.buildpacks` : on ne bloque pas sur une panne.
  check("un commit vise sans .buildpacks retire tout ce qu'il declarait", buildpacksDropped(EN_PLACE, DEUX, []), [MB_REPO, PROXY_REPO]);
  // Un commit en service sans ce fichier ne dit rien : ce que le lock releve
  // vient alors d'ailleurs, et le prochain build le rechargera pareil.
  check("un commit en service sans .buildpacks ne fait rien refuser", buildpacksDropped(EN_PLACE, [], [MB_REPO]), []);
  check("un fichier illisible ne fait rien refuser", buildpacksDropped(EN_PLACE, null, [MB_REPO]), []);
  check("et pas davantage du cote du commit vise", buildpacksDropped(EN_PLACE, DEUX, null), []);

  check(
    "un buildpack absent du build est nomme",
    buildpacksLost(EN_PLACE, [{ repo: MB_REPO }]),
    `buildpack retire par le build : ${PROXY_REPO}`,
  );
  // readBuildpacks rend une liste vide aussi bien sur un journal illisible que
  // sur un journal sans buildpack : confondre les deux aurait mis en
  // quarantaine toute app dont le journal n'a pas pu etre lu.
  check("un releve d'apres build vide ne conclut rien", buildpacksLost(EN_PLACE, []), null);
  check("un releve d'avant vide non plus", buildpacksLost([], EN_PLACE), null);

  // delta-metabase sert ici aussi : son lock recoit l'oauth2-proxy devant
  // l'outil, et son manifeste deplace le sha vers un commit qui ne le declare
  // plus.
  const movedTo = (src: string) => {
    const was = `sha: ${EN_SERVICE}`;
    const at = src.lastIndexOf(was);
    return `${src.slice(0, at)}sha: ${VISE}${src.slice(at + was.length)}`;
  };
  const FILES = (next: string[]) => JSON.stringify({ [EN_SERVICE]: [JVM, MB, PROXY], [VISE]: next });

  const retrait = (manifestSrc: string, env: Record<string, string> = {}, lockSha?: string) => {
    const b = sandbox();
    writeFileSync(join(b.fleet, "manifest.yaml"), manifestSrc);
    const lockSrc = JSON.parse(readFileSync(join(b.fleet, "lock.json"), "utf8"));
    lockSrc.apps[DELTA].buildpacks = [{ repo: MB_REPO, ref: null }, { repo: PROXY_REPO, ref: null }];
    if (lockSha !== undefined) lockSrc.apps[DELTA].source.sha = lockSha;
    writeFileSync(join(b.fleet, "lock.json"), JSON.stringify(lockSrc, null, 2));
    const out = run(b, "apply.ts", [...FLEET, "--app", "delta", "--out-dir", "../sortie"], {
      SCALINGO_API_TOKEN: "faux",
      REAL: JSON.stringify({ [DELTA]: { version: "v0.63.18", sha: EN_SERVICE } }),
      ...env,
    });
    const entry = loadLock(join(b.fleet, "lock.json")).apps[DELTA];
    const incidentFile = join(b.outDir, "incident.md");
    const incident = existsSync(incidentFile) ? readFileSync(incidentFile, "utf8") : "";
    return {
      sha: entry.source.sha.slice(0, 7),
      version: entry.tool.version,
      quarantaine: entry.quarantine?.reason ?? null,
      deploiement: out.calls.some((l) => /^POST \S+\/deployments$/.test(l)),
      refus: /BUILDPACK RETIRE/.test(out.output),
      releve: entry.buildpacks.map((b) => b.repo),
      // Un rejet ne fait pas sortir en erreur, comme ses trois controles
      // freres : c'est l'issue tiree de ce fichier qui porte le signal.
      signale: /buildpack retire .*oauth2-proxy-buildpack/.test(incident),
      // Une panne de GitHub laisse deployer, mais elle ne doit pas rendre le
      // meme silence qu'un controle qui a regarde et n'a rien trouve.
      panne: /\.buildpacks de \S+ illisible/.test(out.output),
      muet: /journal du build illisible/.test(out.output),
      horsForme: /hors forme/.test(out.output),
    };
  };

  check(
    "un deploiement qui retirerait l'oauth2-proxy est refuse avant toute ecriture",
    retrait(movedTo(withoutWait), { BUILDPACKS: FILES([JVM, MB]) }),
    {
      sha: EN_SERVICE.slice(0, 7),
      version: "v0.63.18",
      quarantaine: null,
      deploiement: false,
      refus: true,
      releve: [MB_REPO, PROXY_REPO],
      signale: true,
      panne: false,
      muet: false,
      horsForme: false,
    },
  );
  check(
    "le meme deploiement passe quand le commit vise le declare encore",
    retrait(movedTo(withoutWait), { BUILDPACKS: FILES([JVM, MB, PROXY]), BUILT: `${MB},${PROXY}` }),
    {
      sha: VISE.slice(0, 7),
      version: "v0.63.19",
      quarantaine: null,
      deploiement: true,
      refus: false,
      releve: [MB_REPO, PROXY_REPO],
      signale: false,
      panne: false,
      muet: false,
      horsForme: false,
    },
  );
  // A sha constant le controle prealable ne regarde rien : c'est le releve
  // d'apres build qui attrape le retrait, d'ou qu'il vienne.
  check("un buildpack disparu du build met en quarantaine", retrait(withoutWait, { BUILT: MB }), {
    sha: EN_SERVICE.slice(0, 7),
    version: "v0.63.18",
    quarantaine: `buildpack retire par le build : ${PROXY_REPO}`,
    deploiement: true,
    refus: false,
    releve: [MB_REPO, PROXY_REPO],
    signale: true,
    panne: false,
    muet: false,
    horsForme: false,
  });
  check("un journal de build muet ne met pas en quarantaine", retrait(withoutWait, { BUILT: "" }), {
    sha: EN_SERVICE.slice(0, 7),
    version: "v0.63.19",
    quarantaine: null,
    deploiement: true,
    refus: false,
    // Le releve precedent survit : l'effacer desarmait le controle prealable du
    // passage suivant, qui part de lui, pour le prix d'un journal illisible.
    releve: [MB_REPO, PROXY_REPO],
    signale: false,
    panne: false,
    muet: true,
    horsForme: false,
  });
  // Sans la table, l'API GitHub refuse : le deploiement passe, comme partout
  // ailleurs ici, et l'echeance dit que le controle n'a pas pu etre mene. Un
  // quota de l'API sans GITHUB_TOKEN se presente exactement comme ca.
  check(
    "un .buildpacks illisible laisse deployer, et l'annonce",
    retrait(movedTo(withoutWait), { BUILT: `${MB},${PROXY}` }),
    {
      sha: VISE.slice(0, 7),
      version: "v0.63.19",
      quarantaine: null,
      deploiement: true,
      refus: false,
      releve: [MB_REPO, PROXY_REPO],
      signale: false,
      panne: true,
      muet: false,
      horsForme: false,
    },
  );
  // Le retrait le plus total : le commit vise supprime le `.buildpacks`.
  // L'API GitHub rend 404, qui est une mesure et non une panne : tenu pour
  // inconnu, il laissait passer la disparition de tous les buildpacks.
  check(
    "un commit vise qui supprime le .buildpacks est refuse",
    retrait(movedTo(withoutWait), { BUILDPACKS: JSON.stringify({ [EN_SERVICE]: [JVM, MB, PROXY] }) }),
    {
      sha: EN_SERVICE.slice(0, 7),
      version: "v0.63.18",
      quarantaine: null,
      deploiement: false,
      refus: true,
      releve: [MB_REPO, PROXY_REPO],
      signale: true,
      panne: false,
      muet: false,
      horsForme: false,
    },
  );

  // Un echec de la fenetre de garde n'a pas lu le journal du build : l'ancien
  // placement du constat annoncait pourtant un journal illisible, ce qui est la
  // confusion meme que ce controle existe pour eviter.
  check(
    "une quarantaine de fenetre de garde n'annonce pas de journal illisible",
    retrait(withoutWait, { CONTAINER: "crashed" }),
    {
      sha: EN_SERVICE.slice(0, 7),
      version: "v0.63.18",
      quarantaine: 'conteneur web-1 "crashed" apres le deploiement',
      deploiement: true,
      refus: false,
      releve: [MB_REPO, PROXY_REPO],
      signale: false,
      panne: false,
      muet: false,
      horsForme: false,
    },
  );
  // Le lock n'est pas valide par le schema, a la difference du manifeste, et il
  // sait porter un sha vide qu'une premiere prise en charge en echec y laisse.
  // Le batir en URL aurait fait rendre une absence de fichier par l'API, donc
  // compte tous les buildpacks comme retires.
  check(
    "un sha de lock hors forme n'est pas bati en URL",
    retrait(withoutWait, { BUILT: `${MB},${PROXY}`, BUILDPACKS: JSON.stringify({ [EN_SERVICE]: [JVM, MB, PROXY] }) }, ""),
    {
      sha: EN_SERVICE.slice(0, 7),
      version: "v0.63.19",
      quarantaine: null,
      deploiement: true,
      refus: false,
      releve: [MB_REPO, PROXY_REPO],
      signale: false,
      panne: false,
      muet: false,
      horsForme: true,
    },
  );

  console.log("\nConseils de deblocage, contre un fetch simule");

  // Les deux gardes renvoyaient vers une edition de `lock.json`. Le releve y
  // ecrase l'entree par l'etat reel avant que l'application ne la lise, et
  // l'action commit-lock repousse ce qu'il ecrit : le geste conseille ne
  // survivait a aucun passage ayant l'acces Scalingo. Le conseil doit donc ne
  // nommer que des actions en amont, et ces deux passages mesurent la ligne
  // rendue plutot que le seul fait du refus.
  const conseilDe = (marqueur: string, env: Record<string, string>, enPlace = false) => {
    const b = sandbox();
    writeFileSync(join(b.fleet, "manifest.yaml"), movedTo(withoutWait));
    if (enPlace) {
      const lockSrc = JSON.parse(readFileSync(join(b.fleet, "lock.json"), "utf8"));
      lockSrc.apps[DELTA].buildpacks = [{ repo: MB_REPO, ref: null }, { repo: PROXY_REPO, ref: null }];
      writeFileSync(join(b.fleet, "lock.json"), JSON.stringify(lockSrc, null, 2));
    }
    const out = run(b, "apply.ts", [...FLEET, "--app", "delta", "--out-dir", "../sortie"], {
      SCALINGO_API_TOKEN: "faux",
      REAL: JSON.stringify({ [DELTA]: { version: "v0.63.18", sha: EN_SERVICE } }),
      ...env,
    });
    const lignes = out.output.split("\n");
    const at = lignes.findIndex((l) => l.includes(marqueur));
    const incidentFile = join(b.outDir, "incident.md");
    const incident = existsSync(incidentFile) ? readFileSync(incidentFile, "utf8") : "";
    return {
      conseil: at < 0 ? "(aucun refus)" : (lignes[at + 1] ?? "").trim(),
      deploiement: out.calls.some((l) => /^POST \S+\/deployments$/.test(l)),
      ecarteLeLock: /Editer le lock ne debloque rien/.test(incident),
      renvoieAuLock: /(mettre|mettant) a jour le lock/i.test(out.output + incident),
    };
  };

  check(
    "un commit en service hors de la branche declaree est refuse, et le conseil reste en amont",
    conseilDe("CHANGEMENT DE BRANCHE", { COMPARE: JSON.stringify({ [VISE]: "identical", [EN_SERVICE]: "diverged" }) }),
    {
      conseil: `fusionne ${EN_SERVICE.slice(0, 7)} dans main, ou declare la branche qui le contient`,
      deploiement: false,
      ecarteLeLock: true,
      renvoieAuLock: false,
    },
  );
  check(
    "un buildpack retire est refuse, et le conseil porte sur le .buildpacks du commit vise",
    conseilDe("BUILDPACK RETIRE", { BUILDPACKS: FILES([JVM, MB]) }, true),
    {
      conseil: `remets ${PROXY_REPO} au .buildpacks de ${VISE.slice(0, 7)}, ou vise un commit qui le declare`,
      deploiement: false,
      ecarteLeLock: true,
      renvoieAuLock: false,
    },
  );

  console.log("\nValeurs hors forme venues du lock, contre un fetch simule");

  // git_ref sait valoir un nom de branche, le lock le recopie, et rien ne
  // valide le lock a la difference du manifeste. L'URL batie avec rendait 404,
  // donc null, donc les deux controles se desactivaient sans rien dire.
  {
    const b = sandbox();
    writeFileSync(join(b.fleet, "manifest.yaml"), withoutWait);
    const lockSrc = JSON.parse(readFileSync(join(b.fleet, "lock.json"), "utf8"));
    lockSrc.apps[DELTA].source.sha = "master";
    writeFileSync(join(b.fleet, "lock.json"), JSON.stringify(lockSrc, null, 2));
    const out = run(b, "apply.ts", [...FLEET, "--app", "delta", "--out-dir", "../sortie"], {
      SCALINGO_API_TOKEN: "faux",
      REAL: JSON.stringify({ [DELTA]: { version: "v0.63.18", sha: EN_SERVICE } }),
    });
    check(
      "un sha de lock hors forme n'atteint ni compare ni contents",
      [
        // Le sha de la cible est bien forme et reste interroge : seul celui du
        // lock doit manquer a l'appel.
        out.calls.filter((l) => /\.\.\.master$|ref=master$/.test(l)),
        /hors forme, appartenance du sha a la branche non verifiee/.test(out.output),
        /hors forme, aucun retrait de buildpack verifie/.test(out.output),
      ],
      [[], true, true],
    );
  }

  // Le nom du buildpack vient du journal de build : hors forme owner/name, il
  // n'est ni interrogeable ni liable. Le parc est conforme ici, donc rien ne se
  // deploie, et les echeances de fin de ligne suffisent a faire ecrire le
  // rapport ou vit ce tableau.
  {
    const b = sandbox();
    const lockSrc = JSON.parse(readFileSync(join(b.fleet, "lock.json"), "utf8"));
    lockSrc.apps["osc-fr1/alpha-metabase"].buildpacks = [
      { repo: "https://exemple.test/bp.tgz", ref: null },
      { repo: "Scalingo/metabase|buildpack", ref: null },
      // Un ref vient de la meme source que le depot : `Using branch:` du
      // journal, ou le fragment d'une ligne de `.buildpacks`.
      { repo: "Scalingo/metabase-buildpack", ref: "[x](http://injecte.test)" },
    ];
    writeFileSync(join(b.fleet, "lock.json"), JSON.stringify(lockSrc, null, 2));
    const out = run(b, "apply.ts", [...FLEET, "--out-dir", "../sortie"], {
      SCALINGO_API_TOKEN: "faux",
      REAL: JSON.stringify({ "osc-fr1/beta-metabase": { version: "v0.63.18", sha: EN_SERVICE } }),
    });
    const rapport = readFileSync(join(b.outDir, "incident.md"), "utf8").split("\n");
    const ligne = (motif: string) => rapport.find((l) => l.startsWith("| [alpha-metabase]") && l.includes(motif)) ?? "";
    check(
      "un depot de buildpack hors forme n'atteint pas l'API GitHub",
      // Les buildpacks bien formes des autres apps restent interroges : seuls
      // ceux d'alpha, hors forme, doivent manquer a l'appel.
      out.calls.filter((l) => /exemple\.test|metabase(\||%7C)buildpack/i.test(l)),
      [],
    );
    check(
      "un buildpack hors GitHub n'est pas lie et se dit non verifiable",
      [
        ligne("exemple.test").includes("](https://github.com/https://exemple.test"),
        ligne("exemple.test").includes("| hors GitHub, non vérifiable |"),
      ],
      [false, true],
    );
    // La barre verticale coupait la ligne du tableau, et l'accent grave aurait
    // ferme le code pour laisser passer le reste en markdown.
    check("une barre verticale relevee ne coupe pas la ligne", ligne("metabasebuildpack").split("|").length, 6);
    // Nettoyer le ref sans le poser en code laissait son lien s'activer dans le
    // corps de l'issue : entre accents graves, il se lit au lieu d'agir.
    check(
      "un ref releve est pose en code, pas en markdown",
      ligne("injecte.test").includes("@`[x](http://injecte.test)`"),
      true,
    );
  }

  console.log("\nVersion en service inconnue, contre un fetch simule");

  {
    const b = sandbox();
    writeFileSync(join(b.fleet, "manifest.yaml"), bumped);
    const lockSrc = readFileSync(join(b.fleet, "lock.json"), "utf8");
    const at = lockSrc.indexOf('"version": "v0.63.18"', lockSrc.indexOf(DELTA));
    writeFileSync(join(b.fleet, "lock.json"), `${lockSrc.slice(0, at)}"version": "latest"${lockSrc.slice(at + '"version": "v0.63.18"'.length)}`);
    const out = run(b, "apply.ts", [...FLEET, "--app", "delta", "--out-dir", "../sortie"], {
      SCALINGO_API_TOKEN: "faux",
      REAL: JSON.stringify({ [DELTA]: { version: "latest", sha: "a".repeat(40) } }),
    });
    const entry = loadLock(join(b.fleet, "lock.json")).apps[DELTA];
    check(
      "une variable a latest refuse la cible au lieu de la deployer",
      [
        out.calls.some((l) => /^POST \S+\/deployments$/.test(l)),
        entry.tool.version,
        entry.quarantine,
        /VERSION EN SERVICE INCONNUE : METABASE_VERSION porte latest/.test(out.output),
      ],
      [false, "latest", null, true],
    );
  }
  console.log("\nReleve des avis amont, contre un fetch simule");

  // Le parc de test est en v0.63.18 : cet avis la couvre et annonce v0.63.20.
  // L'avis du depot amont est la seule source qui le dise, aucune datasource de
  // paquets n'exposant un outil installe par un buildpack.
  const COVERS_FLEET = JSON.stringify([
    {
      ghsa_id: "GHSA-parc-test",
      cve_id: null,
      severity: "critical",
      summary: "faille du parc de test",
      html_url: "https://github.com/metabase/metabase/security/advisories/GHSA-parc-test",
      published_at: "2026-10-28T00:00:00Z",
      withdrawn_at: null,
      vulnerabilities: [{ vulnerable_version_range: ">= x.63.0, < x.63.20", patched_versions: "x.63.20" }],
    },
  ]);

  const quiet = sandbox();
  const quietRun = run(quiet, "apply.ts", ["--dry-run", ...FLEET]);
  check(
    "un amont sans avis le dit, plutot que de se taire",
    [quietRun.status, /Aucun avis amont ne porte sur les versions en service\. 0 avis confrontes sur 1 depot\(s\)\./.test(quietRun.output)],
    [0, true],
  );

  const exposed = sandbox();
  const exposedRun = run(exposed, "apply.ts", [...FLEET, "--out-dir", "../sortie"], {
    SCALINGO_API_TOKEN: "faux",
    REAL: JSON.stringify({ "osc-fr1/beta-metabase": { version: "v0.63.18", sha: "a".repeat(40) } }),
    ADVISORIES: COVERS_FLEET,
  });
  if (exposedRun.status !== 0) console.log(exposedRun.output);
  check(
    "la version en service couverte par un avis est signalee, avec son correctif",
    [
      exposedRun.status,
      /osc-fr1\/alpha-metabase : v0\.63\.18 est affectee par 1 avis \(GHSA-parc-test\), corrigee en v0\.63\.20/.test(exposedRun.output),
      /--propose-security` ouvre la pull request qui porte la montee/.test(exposedRun.output),
    ],
    [0, true, true],
  );
  // Un appel par couple depot et version, et non par application : les quatre
  // apps du parc partagent le meme amont a la meme version.
  check(
    "un seul appel aux avis pour tout le parc",
    exposedRun.calls.filter((l) => l.includes("/security-advisories")).length,
    1,
  );
  const exposedDashboard = readFileSync(join(exposed.outDir, "incident.md"), "utf8");
  check(
    "le tableau de bord porte l'avis, son correctif et l'etat",
    [
      /^\| \[alpha-metabase\]\S+ \| \[v0\.63\.18\]\S+ \| critique, \[GHSA-parc-test\]\S+ \| \[v0\.63\.20\]\S+ \| affectée \|$/m.test(exposedDashboard),
      /### Avis de sécurité amont\n\n- \*\*osc-fr1\/alpha-metabase\*\* : v0\.63\.18 vers v0\.63\.20\n  - \[GHSA-parc-test\]\S+, critique : faille du parc de test\n/.test(exposedDashboard),
    ],
    [true, true],
  );

  // Sans avis, le tableau le dit app par app : une colonne vide se lirait comme
  // une absence de releve.
  const indemne = sandbox();
  run(indemne, "apply.ts", [...FLEET, "--out-dir", "../sortie"], { SCALINGO_API_TOKEN: "faux", REAL: JSON.stringify({ "osc-fr1/beta-metabase": { version: "v0.63.18", sha: "a".repeat(40) } }) });
  const indemneDashboard = readFileSync(join(indemne.outDir, "incident.md"), "utf8");
  check(
    "sans avis, le tableau dit indemne et ne demande rien",
    [
      /^\| \[alpha-metabase\]\S+ \| \[v0\.63\.18\]\S+ \| aucun \|\s*\| indemne \|$/m.test(indemneDashboard),
      /### Avis de sécurité amont/.test(indemneDashboard),
    ],
    [true, false],
  );

  console.log("\nVeille de fin de vie de la ligne, contre un fetch simule");

  // Le parc de test est en v0.63.18. Les lignes ci-dessous sont celles de
  // Metabase au 2026-11-04 : la 0.63 est morte, la 0.64 est le support long, et
  // la 0.65 est plus recente tout en mourant onze mois plus tot.
  const LINES_REELLES = JSON.stringify([
    { name: "0.65", isLts: false, isEol: false, eolFrom: "2027-01-01" },
    { name: "0.64", isLts: true, isEol: false, eolFrom: "2027-12-01" },
    { name: "0.63", isLts: false, isEol: true, eolFrom: "2026-11-01" },
  ]);
  // La meme source, a ceci pres que la ligne en service vit encore : il n'y a
  // plus d'echeance, seulement un support long plus recent.
  const LINES_VIVANTE = JSON.stringify([
    { name: "0.64", isLts: true, isEol: false, eolFrom: "2027-12-01" },
    { name: "0.63", isLts: false, isEol: false, eolFrom: "2027-06-01" },
  ]);

  const finDeVie = sandbox();
  const finDeVieRun = run(finDeVie, "apply.ts", ["--dry-run", ...FLEET], { LIFECYCLE: LINES_REELLES });
  check(
    "une ligne en fin de support devient une echeance, qui nomme le support long en cours",
    [
      finDeVieRun.status,
      /osc-fr1\/alpha-metabase : v0\.63\.18 est sur la ligne 0\.63, en fin de support depuis le 2026-11-01, 0\.64 est le support long en cours/.test(finDeVieRun.output),
    ],
    [0, true],
  );
  // L'echeance dit deja tout : la redire dans le constat de ligne ferait lire
  // deux fois la meme chose a chaque passage.
  check(
    "et le constat de ligne ne la repete pas",
    /au regard de la fin de vie de leur ligne/.test(finDeVieRun.output),
    false,
  );
  // Un appel par outil, et non par application : les quatre apps du parc
  // partagent le meme outil a la meme version.
  check(
    "un seul appel a la source pour tout le parc",
    finDeVieRun.calls.filter((l) => l.includes("endoflife.date")).length,
    1,
  );

  // Sur un parc homogene, la memoire du verdict par couple suffirait a ne faire
  // qu'un appel : le compteur ci-dessus passerait sans le cache de lifecycleFor.
  // Deux versions du meme outil separent les deux, l'une etant sur une ligne
  // morte et l'autre sur le support long.
  const heterogene = sandbox();
  writeFileSync(
    join(heterogene.fleet, "manifest.yaml"),
    (() => {
      const at = fixtureSrc.lastIndexOf("version: v0.63.18");
      return `${fixtureSrc.slice(0, at)}version: v0.64.5.1${fixtureSrc.slice(at + "version: v0.63.18".length)}`;
    })(),
  );
  const heterogeneLock = JSON.parse(lockFixture) as { apps: Record<string, { tool: { version: string } }> };
  heterogeneLock.apps["osc-secnum-fr1/delta-metabase"].tool.version = "v0.64.5.1";
  writeFileSync(join(heterogene.fleet, "lock.json"), JSON.stringify(heterogeneLock, null, 2));
  const heterogeneRun = run(heterogene, "apply.ts", ["--dry-run", ...FLEET], { LIFECYCLE: LINES_REELLES });
  check(
    "deux versions du meme outil se jugent sur un seul appel",
    [
      heterogeneRun.status,
      heterogeneRun.calls.filter((l) => l.includes("endoflife.date")).length,
      /3 echeance\(s\) a prevoir/.test(heterogeneRun.output),
      /delta-metabase : v0\.64\.5\.1/.test(heterogeneRun.output),
    ],
    [0, 1, true, false],
  );

  // Elastic n'annonce aucune date de fin, et Kibana comme Logstash sont dans la
  // table avec un nom chez la source. Une fin que la source ne date pas ne peut
  // etre ni proche ni lointaine : la taire ferait compter cette ligne parmi
  // celles que rien ne menace, soit un "supporte" sans appui.
  const sansDate = sandbox();
  const sansDateRun = run(sansDate, "apply.ts", ["--dry-run", ...FLEET], {
    LIFECYCLE: JSON.stringify([{ name: "0.63", isLts: false, isEol: false, eolFrom: null }]),
  });
  check(
    "une fin que la source ne date pas se dit, et ne passe pas pour une ligne saine",
    [
      sansDateRun.status,
      /osc-fr1\/alpha-metabase : v0\.63\.18 est sur la ligne 0\.63, dont metabase ne date aucune fin de support/.test(sansDateRun.output),
      /Aucune ligne en service n'approche/.test(sansDateRun.output),
      /echeance\(s\) a prevoir/.test(sansDateRun.output),
    ],
    [0, true, false, false],
  );

  // Une date hors forme est ramenee a une absence de date par le garde qui
  // evite un NaN. Elle se dit telle quelle, sinon un changement de forme de la
  // source ne se verrait nulle part.
  const dateIllisible = sandbox();
  const dateIllisibleRun = run(dateIllisible, "apply.ts", ["--dry-run", ...FLEET], {
    LIFECYCLE: JSON.stringify([{ name: "0.63", isLts: false, isEol: false, eolFrom: "bientot" }]),
  });
  check(
    "une date hors forme se dit telle quelle",
    [
      dateIllisibleRun.status,
      /osc-fr1\/alpha-metabase : v0\.63\.18 est sur la ligne 0\.63, fin de support annoncee "bientot", date illisible/.test(dateIllisibleRun.output),
      /Aucune ligne en service n'approche/.test(dateIllisibleRun.output),
    ],
    [0, true, false],
  );

  const horsLts = sandbox();
  const horsLtsRun = run(horsLts, "apply.ts", ["--dry-run", ...FLEET], { LIFECYCLE: LINES_VIVANTE });
  check(
    "un support long plus recent se constate, sans echeance",
    [
      horsLtsRun.status,
      /osc-fr1\/alpha-metabase : v0\.63\.18 est sur la ligne 0\.63, supportee jusqu'au 2027-06-01, 0\.64 est de support long jusqu'au 2027-12-01/.test(horsLtsRun.output),
      /Changer de ligne se decide en pull request\./.test(horsLtsRun.output),
      /echeance\(s\) a prevoir/.test(horsLtsRun.output),
    ],
    [0, true, true, false],
  );

  // Une veille muette doit dire qu'elle a regarde : sans ce decompte, une ligne
  // que rien ne menace et un releve en panne rendent le meme silence.
  const surLts = sandbox();
  const surLtsRun = run(surLts, "apply.ts", ["--dry-run", ...FLEET], {
    LIFECYCLE: JSON.stringify([{ name: "0.63", isLts: true, isEol: false, eolFrom: "2028-01-01" }]),
  });
  check(
    "une ligne que rien ne menace le dit, plutot que de se taire",
    [
      surLtsRun.status,
      /Aucune ligne en service n'approche de sa fin de support\. 1 ligne\(s\) relevee\(s\) sur 1 produit\(s\)\./.test(surLtsRun.output),
    ],
    [0, true],
  );

  // Une version qu'aucune ligne de la source ne porte, l'edition Enterprise de
  // Metabase par exemple : le constat dit qu'il n'y a pas de verdict, il ne se
  // tait pas, un faux "supporte" etant pire qu'une fin de vie inconnue.
  const horsSource = sandbox();
  const horsSourceRun = run(horsSource, "apply.ts", ["--dry-run", ...FLEET], {
    LIFECYCLE: JSON.stringify([{ name: "0.65", isLts: true, isEol: false, eolFrom: "2028-01-01" }]),
  });
  check(
    "une version qu'aucune ligne ne porte est dite sans verdict",
    [
      horsSourceRun.status,
      /osc-fr1\/alpha-metabase : v0\.63\.18 : aucune ligne de metabase ne la porte, aucun verdict/.test(horsSourceRun.output),
      /Aucune ligne en service n'approche/.test(horsSourceRun.output),
    ],
    [0, true, false],
  );

  // Une version flottante et une version qu'aucune ligne ne porte rendent toutes
  // deux un verdict nul, pour deux raisons differentes. Les dire sous la meme
  // phrase rendrait la premiere fausse : la source porte bien la ligne 0.63,
  // c'est la version qui ne designe rien.
  const flottante = sandbox();
  writeFileSync(join(flottante.fleet, "manifest.yaml"), fixtureSrc.replaceAll("version: v0.63.18", "version: v0.63.x"));
  writeFileSync(join(flottante.fleet, "lock.json"), lockFixture.replaceAll('"version": "v0.63.18"', '"version": "v0.63.x"'));
  const flottanteRun = run(flottante, "apply.ts", ["--dry-run", ...FLEET], { LIFECYCLE: LINES_REELLES });
  check(
    "une version flottante est dite illisible, et non absente de la source",
    [
      flottanteRun.status,
      /osc-fr1\/alpha-metabase : v0\.63\.x : version illisible, aucun verdict/.test(flottanteRun.output),
      /aucune ligne de metabase ne la porte/.test(flottanteRun.output),
    ],
    [0, true, false],
  );

  // Un outil que la table ne rapproche d'aucun produit de la source : la veille
  // se tait sans interroger quoi que ce soit, plutot que de deviner son nom.
  const inconnu = sandbox();
  writeFileSync(
    join(inconnu.fleet, "manifest.yaml"),
    fixtureSrc.replaceAll("      env: METABASE_VERSION\n", "      env: NGINX_VERSION\n      upstream:\n        repo: nginx/nginx\n"),
  );
  const inconnuRun = run(inconnu, "apply.ts", ["--dry-run", ...FLEET], { LIFECYCLE: LINES_REELLES });
  check(
    "un outil hors de la table de fin de vie reste muet, et n'est pas interroge",
    [
      inconnuRun.status,
      inconnuRun.calls.filter((l) => l.includes("endoflife.date")).length,
      /fin de vie|support long|ligne en service/.test(inconnuRun.output),
    ],
    [0, 0, false],
  );

  // Une date que la forme accepte et que le calendrier refuse rendait NaN, et
  // `NaN <= seuil` etant faux, la ligne passait pour saine. C'est le faux
  // "supporte" exact que le garde dit empecher.
  const dateImpossible = sandbox();
  const dateImpossibleRun = run(dateImpossible, "apply.ts", ["--dry-run", ...FLEET], {
    LIFECYCLE: JSON.stringify([{ name: "0.63", isLts: false, isEol: false, eolFrom: "2026-13-01" }]),
  });
  check(
    "une date que le calendrier refuse ne passe pas pour une ligne saine",
    [
      dateImpossibleRun.status,
      /osc-fr1\/alpha-metabase : v0\.63\.18 est sur la ligne 0\.63, fin de support annoncee "2026-13-01", date illisible/.test(dateImpossibleRun.output),
      /Aucune ligne en service n'approche/.test(dateImpossibleRun.output),
    ],
    [0, true, false],
  );

  // Un releve en panne n'est pas un parc sain. Sans echeance, warnings redevient
  // vide, le rapport repasse en etat sain et l'action qui notifie annonce un
  // retour a la normale sur un parc dont la ligne peut avoir cesse de recevoir
  // des correctifs : un 503 chez la source suffirait a envoyer cette fausse
  // bonne nouvelle. Meme garde que pour une liste de stacks illisible.
  const sourceEnPanne = sandbox();
  const sourceEnPanneRun = run(sourceEnPanne, "apply.ts", [...FLEET, "--out-dir", "../sortie"], {
    SCALINGO_API_TOKEN: "faux",
    REAL: JSON.stringify({ "osc-fr1/beta-metabase": { version: "v0.63.18", sha: "a".repeat(40) } }),
    EOL_OUTAGE: "1",
  });
  const sourceEnPanneDashboard = readFileSync(join(sourceEnPanne.outDir, "incident.md"), "utf8");
  check(
    "une source de fin de vie injoignable laisse une echeance, et non un parc sain",
    [
      sourceEnPanneRun.status,
      /Fin de vie illisible sur metabase : aucun verdict de ligne sur cet outil\./.test(sourceEnPanneRun.output),
      /- \*\*metabase\*\* : fin de vie de metabase illisible, aucune echeance de ligne n'a pu etre verifiee/.test(sourceEnPanneDashboard),
      /<!-- etat: sain -->/.test(sourceEnPanneDashboard),
    ],
    [0, true, true, false],
  );

  // L'echeance remonte dans l'issue d'etat du parc par le meme chemin que la
  // depreciation d'un stack. Le constat de ligne, lui, reste au journal : il
  // durerait des mois dans l'issue sans qu'aucune date ne tombe.
  const issue = sandbox();
  run(issue, "apply.ts", [...FLEET, "--out-dir", "../sortie"], {
    SCALINGO_API_TOKEN: "faux",
    REAL: JSON.stringify({ "osc-fr1/beta-metabase": { version: "v0.63.18", sha: "a".repeat(40) } }),
    LIFECYCLE: LINES_REELLES,
  });
  const issueDashboard = readFileSync(join(issue.outDir, "incident.md"), "utf8");
  check(
    "l'issue d'etat porte l'echeance de fin de support",
    /- \*\*osc-fr1\/alpha-metabase\*\* : v0\.63\.18 est sur la ligne 0\.63, en fin de support depuis le 2026-11-01/.test(issueDashboard),
    true,
  );

  console.log("\nProposition de montee de securite, contre un fetch simule");

  const secured = sandbox();
  const securedRun = run(secured, "apply.ts", ["--propose-security", ...FLEET, "--out-dir", "../sortie"], {
    ADVISORIES: COVERS_FLEET,
  });
  if (securedRun.status !== 0) console.log(securedRun.output);
  // Aucun acces a Scalingo : les avis de l'amont et le manifeste suffisent a
  // rendre le verdict, et c'est le manifeste seul qui est edite. L'hote est
  // ancre : en sous-chaine, "https://ailleurs.test/api.github.com/" passerait.
  const ADVISORY_CALL = /^GET https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/security-advisories\?/;
  check(
    "la proposition n'interroge que l'amont, jamais Scalingo",
    [securedRun.status, securedRun.calls.filter((l) => !ADVISORY_CALL.test(l))],
    [0, []],
  );
  const securedSrc = readFileSync(join(secured.fleet, "manifest.yaml"), "utf8");
  check(
    "les versions montent dans le manifeste, sauf celle de l'app en pause",
    (parse(securedSrc) as typeof fixture).apps.map((a) => [a.app, (a.tool as { version: string }).version]),
    [
      ["alpha-metabase", "v0.63.20"],
      ["beta-metabase", "v0.63.18"],
      ["gamma-metabase", "v0.63.20"],
      ["delta-metabase", "v0.63.20"],
    ],
  );
  check("rien d'autre que les versions ne change", securedSrc, fixtureSrc.replaceAll("version: v0.63.18", "version: v0.63.20").replace("version: v0.63.20\n\n  - app: gamma", "version: v0.63.18\n\n  - app: gamma"));
  check("le lock n'est pas reecrit", readFileSync(join(secured.fleet, "lock.json"), "utf8"), lockFixture);
  check("rien n'est ecrit dans le repertoire courant", listDir(secured.cwd), []);
  check("la proposition est deposee dans --out-dir", listDir(secured.outDir), ["pr-body.md", "pr-title.txt", "security-proposal.json"]);
  check(
    "le titre nomme l'outil et le nombre d'apps",
    readFileSync(join(secured.outDir, "pr-title.txt"), "utf8"),
    "Monter Metabase sur 3 app(s), avis de securite\n",
  );
  check(
    "le corps liste chaque montee et l'avis qui la motive",
    readFileSync(join(secured.outDir, "pr-body.md"), "utf8").split("\n").filter((l) => l.startsWith("- `")),
    [
      "- `alpha-metabase` : Metabase v0.63.18 vers v0.63.20 (GHSA-parc-test)",
      "- `gamma-metabase` : Metabase v0.63.18 vers v0.63.20 (GHSA-parc-test)",
      "- `delta-metabase` : Metabase v0.63.18 vers v0.63.20 (GHSA-parc-test)",
    ],
  );

  const dryProposeSecurity = run(sandbox(), "apply.ts", ["--propose-security", "--dry-run", ...FLEET, "--out-dir", "../sortie"], {
    ADVISORIES: COVERS_FLEET,
  });
  check(
    "en plan, elle annonce les montees sans rien ecrire",
    [dryProposeSecurity.status, /3 montee\(s\) de securite a proposer \(plan/.test(dryProposeSecurity.output)],
    [0, true],
  );

  // Une faille sans correctif atteignable est constatee et rien n'est propose :
  // il n'existe pas toujours de version corrigee le jour ou on l'apprend, et la
  // reclamer a chaque passage en ferait l'alerte permanente qu'on ignore.
  const NO_FIX_FLEET = JSON.stringify(
    (JSON.parse(COVERS_FLEET) as Array<{ vulnerabilities: Array<Record<string, string>> }>).map((a) => ({
      ...a,
      vulnerabilities: [{ vulnerable_version_range: ">= x.63.0, < x.64.0", patched_versions: "" }],
    })),
  );
  const stuck = sandbox();
  const stuckRun = run(stuck, "apply.ts", [...FLEET, "--out-dir", "../sortie"], {
    SCALINGO_API_TOKEN: "faux",
    REAL: JSON.stringify({ "osc-fr1/beta-metabase": { version: "v0.63.18", sha: "a".repeat(40) } }),
    ADVISORIES: NO_FIX_FLEET,
  });
  const stuckDashboard = readFileSync(join(stuck.outDir, "incident.md"), "utf8");
  check(
    "sans correctif atteignable : constatee au tableau, hors de ce qui demande une intervention",
    [
      stuckRun.status,
      /aucun correctif atteignable dans sa ligne/.test(stuckRun.output),
      /\| aucun atteignable dans sa ligne \| affectée \|$/m.test(stuckDashboard),
      /### Avis de sécurité amont/.test(stuckDashboard),
    ],
    [0, true, true, false],
  );
  const stuckPropose = run(sandbox(), "apply.ts", ["--propose-security", ...FLEET, "--out-dir", "../sortie"], { ADVISORIES: NO_FIX_FLEET });
  check(
    "et rien n'est propose",
    [stuckPropose.status, /Aucune montee de securite a proposer/.test(stuckPropose.output)],
    [0, true],
  );

  // Une app en pause est constatee et jamais proposee : rien n'y est deploye.
  // Le tableau la designait pourtant dans ce qui demande une intervention, en
  // renvoyant vers une commande qui l'ecarte : le marqueur restait leve sur une
  // faille que rien dans le watcher ne pouvait refermer.
  //
  // Le parc est amene a un etat ou seule l'app en pause est affectee : les
  // autres sont montees en v0.63.20 au manifeste comme au lock, donc conformes
  // et jamais deployees par ce passage.
  const ONLY_PAUSED_SRC = fixtureSrc
    .replaceAll("version: v0.63.18", "version: v0.63.20")
    .replace(/(- app: beta-metabase[\s\S]*?)version: v0\.63\.20/, "$1version: v0.63.18");
  const pausedLock = JSON.parse(lockFixture) as { apps: Record<string, { tool: { version: string } }> };
  for (const [key, entry] of Object.entries(pausedLock.apps)) {
    if (!key.endsWith("/beta-metabase")) entry.tool.version = "v0.63.20";
  }
  const pausedOnly = sandbox();
  writeFileSync(join(pausedOnly.fleet, "manifest.yaml"), ONLY_PAUSED_SRC);
  writeFileSync(join(pausedOnly.fleet, "lock.json"), JSON.stringify(pausedLock, null, 2) + "\n");
  // Le montage se verifie lui-meme : seule l'app en pause doit rester en
  // v0.63.18. Pose par une expression sur le texte du manifeste, il se defait
  // sans bruit a la moindre retouche de la fixture, et le test continuerait de
  // passer en n'eprouvant plus rien.
  check(
    "seule l'app en pause est laissee sous l'avis",
    (parse(ONLY_PAUSED_SRC) as typeof fixture).apps.map((a) => [a.app, a.paused === true, (a.tool as { version: string }).version]),
    [
      ["alpha-metabase", false, "v0.63.20"],
      ["beta-metabase", true, "v0.63.18"],
      ["gamma-metabase", false, "v0.63.20"],
      ["delta-metabase", false, "v0.63.20"],
    ],
  );
  const pausedRun = run(pausedOnly, "apply.ts", [...FLEET, "--out-dir", "../sortie"], {
    SCALINGO_API_TOKEN: "faux",
    REAL: JSON.stringify({ "osc-fr1/beta-metabase": { version: "v0.63.18", sha: "a".repeat(40) } }),
    ADVISORIES: COVERS_FLEET,
  });
  const pausedDashboard = readFileSync(join(pausedOnly.outDir, "incident.md"), "utf8");
  check(
    "une app en pause affectee est constatee, jamais portee en intervention",
    [
      pausedRun.status,
      /beta-metabase : v0\.63\.18 est affectee par 1 avis \(GHSA-parc-test\), corrigee en v0\.63\.20, non proposee car en pause/.test(pausedRun.output),
      /\| \[v0\.63\.20\]\S+ \(en pause, non proposé\) \| en pause, affectée \|$/m.test(pausedDashboard),
      /### Avis de sécurité amont/.test(pausedDashboard),
      /ouvre la pull request qui porte la montee/.test(pausedRun.output),
    ],
    [0, true, true, false, false],
  );
  const pausedPropose = run(pausedOnly, "apply.ts", ["--propose-security", ...FLEET, "--out-dir", "../sortie2"], { ADVISORIES: COVERS_FLEET });
  check(
    "et rien n'est propose pour elle",
    [pausedPropose.status, /Aucune montee de securite a proposer/.test(pausedPropose.output), readFileSync(join(pausedOnly.fleet, "manifest.yaml"), "utf8") === ONLY_PAUSED_SRC],
    [0, true, true],
  );

  // Deux instances homonymes dans deux regions : `init` en ecrit de telles
  // entrees, le schema ne contraint pas l'unicite du nom et --validate ne la
  // verifie pas. Designees par le nom seul, elles rendaient le meme rang dans le
  // document : la seconde se faisait ecarter sur un message faux et sa montee
  // n'etait jamais proposee, le passage sortant en succes.
  const HOMONYMS_SRC = fixtureSrc.replace("- app: alpha-metabase", "- app: metabase").replace("- app: gamma-metabase", "- app: metabase");
  const homonyms = sandbox();
  writeFileSync(join(homonyms.fleet, "manifest.yaml"), HOMONYMS_SRC);
  const homonymsRun = run(homonyms, "apply.ts", ["--propose-security", ...FLEET, "--out-dir", "../sortie"], {
    ADVISORIES: COVERS_FLEET,
  });
  check(
    "deux apps homonymes dans deux regions montent toutes les deux",
    [
      homonymsRun.status,
      /introuvable dans le manifeste/.test(homonymsRun.output),
      (parse(readFileSync(join(homonyms.fleet, "manifest.yaml"), "utf8")) as typeof fixture).apps.map((a) => [a.region, a.app, (a.tool as { version: string }).version]),
    ],
    [
      0,
      false,
      [
        ["osc-fr1", "metabase", "v0.63.20"],
        ["osc-fr1", "beta-metabase", "v0.63.18"],
        ["osc-secnum-fr1", "metabase", "v0.63.20"],
        ["osc-secnum-fr1", "delta-metabase", "v0.63.20"],
      ],
    ],
  );

  // Les deux propositions ecrivent pr-title.txt et pr-body.md au meme endroit.
  const bothProposals = run(sandbox(), "apply.ts", ["--propose-db", "--propose-security", ...FLEET]);
  check(
    "les deux propositions ensemble sont refusees",
    [bothProposals.status, /un passage par proposition/.test(bothProposals.output), bothProposals.calls],
    [1, true, []],
  );

  console.log("\nPremier manifeste par init, contre un fetch simule");

  // Le parc simule de fetch-init.ts : quatre apps decrites entierement, quatre a
  // ecarter pour une raison chacune, une sans outil connu.
  const INIT_FETCH = pathToFileURL(join(FIXTURES, "fetch-init.ts")).href;
  const SECRET = "valeur-secrete-qui-ne-doit-sortir-nulle-part";
  const REGIONS = ["--region", "osc-fr1", "--region", "osc-secnum-fr1"];
  const NEW_FLEET = ["--manifest", "../neuf/manifest.yaml", "--lock", "../neuf/lock.json"];
  const TOKEN = { SCALINGO_API_TOKEN: "faux" };
  type GeneratedApp = {
    app: string;
    region: string;
    paused?: boolean;
    backup?: string;
    database?: { version: string };
    source: { repo: string; branch: string; sha: string };
    tool: { env: string; version: string };
  };
  const readGenerated = (b: Sandbox) => {
    const file = join(b.root, "neuf", "manifest.yaml");
    const src = existsSync(file) ? readFileSync(file, "utf8") : "";
    return { file, src, manifest: parse(src) as { defaults: unknown; apps: GeneratedApp[] } | null };
  };

  const fresh = sandbox();
  const init = run(fresh, "init.ts", [...REGIONS, ...NEW_FLEET], TOKEN, INIT_FETCH);
  if (init.status !== 0) console.log(init.output);
  const generated = readGenerated(fresh);
  const generatedApps = generated.manifest?.apps ?? [];

  check("init ecrit le manifeste designe, repertoire compris", [init.status, existsSync(generated.file)], [0, true]);
  check("le manifeste genere est valide contre le schema", validate(generated.manifest), true);
  check("les reglages par defaut sont ceux du parc", generated.manifest?.defaults, {
    policy: { minor: "auto", major: "pr" },
    backup: "required",
  });
  check(
    "seules les apps decrites entierement sont retenues, par region puis par nom",
    generatedApps.map(appKey),
    ["osc-fr1/alpha-metabase", "osc-fr1/beta-metabase", "osc-fr1/grafana-interne", "osc-secnum-fr1/zeta-metabase"],
  );
  check("une app est decrite telle qu'elle tourne", generatedApps[0], {
    app: "alpha-metabase",
    region: "osc-fr1",
    database: { version: "16.15.0-1" },
    source: { repo: "exemple/metabase-scalingo", branch: "main", sha: "a".repeat(40) },
    tool: { env: "METABASE_VERSION", version: "v0.63.18" },
  });
  check("la branche suivie vient du lien de l'app a son depot", generatedApps[1]?.source.branch, "oauth2");
  check("le sha est celui du dernier deploiement, meme en echec", generatedApps[1]?.source.sha, "b".repeat(40));
  check("deux bases sur l'app : aucune n'est pilotee", generatedApps[1]?.database, undefined);
  check("sans addon de base, la sauvegarde est declaree impossible", generatedApps[2]?.backup, "not-available");
  check("un outil hors Metabase est retenu par sa variable", generatedApps[2]?.tool, { env: "GRAFANA_VERSION", version: "11.2.0" });

  const schemaLine = new RegExp(
    `^# yaml-language-server: \\$schema=https://raw\\.githubusercontent\\.com/[^/]+/[^/]+/v${JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")).version.replace(/\./g, "\\.")}/(.+)$`,
  ).exec(generated.src.split("\n")[0]);
  check(
    "la ligne $schema vise le schema du moteur, au tag de sa version",
    [Boolean(schemaLine), schemaLine ? existsSync(join(import.meta.dirname, "..", schemaLine[1])) : false],
    [true, true],
  );

  check("une version flottante est ecartee", /gamma-metabase : METABASE_VERSION="latest"/.test(init.output), true);
  check("une app sans depot lie est ecartee", /delta-metabase : aucun depot lie/.test(init.output), true);
  check("un depot lie sans branche est ecarte", /eta-metabase : depot lie sans branche/.test(init.output), true);
  check("un git_ref qui n'est pas un sha est ecarte",/epsilon-metabase : git_ref "master"/.test(init.output), true);
  check("une app sans outil connu n'est pas citee", init.output.includes("site-vitrine"), false);
  check("aucun secret ne sort, ni a l'ecran ni dans le manifeste", [init.output.includes(SECRET), generated.src.includes(SECRET)], [false, false]);

  const pausedApps = (m: { apps: GeneratedApp[] } | null) => (m?.apps ?? []).filter((a) => a.paused).map((a) => a.app);
  check("une app hors du compte de l'acces est ecrite en pause, et elle seule", pausedApps(generated.manifest), ["zeta-metabase"]);
  check(
    "la pause dit pourquoi, au-dessus du champ",
    /\n {4}# proprietaire autre-equipe, hors compte : lue, jamais ecrite\n {4}paused: true\n/.test(generated.src),
    true,
  );
  const accountUnread = sandbox();
  const accountUnreadRun = run(accountUnread, "init.ts", [...REGIONS, ...NEW_FLEET], { ...TOKEN, ACCOUNT_UNREADABLE: "1" }, INIT_FETCH);
  check(
    "compte illisible : init le dit une fois et ne deduit aucune pause",
    [
      accountUnreadRun.status,
      accountUnreadRun.output.split("Compte de l'acces illisible").length - 1,
      pausedApps(readGenerated(accountUnread).manifest),
      readGenerated(accountUnread).manifest?.apps.length,
    ],
    [0, 1, [], 4],
  );
  const ownerUnread = sandbox();
  const ownerUnreadRun = run(
    ownerUnread,
    "init.ts",
    [...REGIONS, ...NEW_FLEET],
    { ...TOKEN, OWNER_UNREADABLE: "alpha-metabase", OWNER_MISSING: "zeta-metabase" },
    INIT_FETCH,
  );
  check(
    "proprietaire illisible : l'app est gardee, sans pause deduite, et init le note",
    [
      ownerUnreadRun.status,
      readGenerated(ownerUnread).manifest?.apps.map(appKey),
      pausedApps(readGenerated(ownerUnread).manifest),
      ownerUnreadRun.output.split("proprietaire illisible").length - 1,
      /Releve impossible/.test(ownerUnreadRun.output),
    ],
    [0, generatedApps.map(appKey), [], 2, false],
  );

  const readOnly = [
    /^(GET|HEAD) /,
    /^POST https:\/\/auth\.scalingo\.com\/v1\/tokens\/exchange$/,
    /^POST https:\/\/api\.[^/]+\/v1\/apps\/[^/]+\/addons\/[^/]+\/token$/,
  ];
  check("init ne fait que lire", init.calls.filter((l) => !readOnly.some((re) => re.test(l))), []);
  check("init n'ecrit que le manifeste", [listDir(fresh.cwd), listDir(join(fresh.root, "neuf"))], [[], ["manifest.yaml"]]);
  check(
    "la commande suivante amorce le lock du manifeste ecrit, sans la lancer",
    /\n {2}node \S+\/src\/apply\.ts --adopt --manifest \S+\/neuf\/manifest\.yaml --lock \S+\/neuf\/lock\.json\n/.test(init.output),
    true,
  );

  // Les annotations sont relues par les expressions memes de la configuration
  // Renovate : une annotation de forme approchante passerait le schema et
  // --validate, et Renovate ne la verrait pas.
  const managers = ["renovate/base.json", "renovate.json"]
    .map((f) => join(import.meta.dirname, "..", f))
    .filter((f) => existsSync(f))
    .flatMap((f) => (JSON.parse(readFileSync(f, "utf8")).customManagers ?? []) as CustomManager[])
    .filter((m) => m.matchStrings?.some((s) => s.startsWith("- app: ")));
  const shaManager = managers.find((m) => m.matchStrings?.some((p) => p.includes("currentDigest")));
  const versionManager = managers.find((m) => m !== shaManager);
  check("la configuration Renovate lit le sha et la version", [Boolean(shaManager), Boolean(versionManager)], [true, true]);
  check(
    "chaque sha genere est lu par Renovate",
    extract(shaManager, generated.src).map((g) => [g.depName, g.datasource, g.repo, g.currentValue, g.currentDigest]),
    generatedApps.map((a) => [a.app, "git-refs", a.source.repo, a.source.branch, a.source.sha]),
  );
  check(
    "chaque version generee est lue par Renovate, avec l'amont de l'outil",
    extract(versionManager, generated.src).map((g) => [g.depName, g.datasource, g.packageName, g.currentValue]),
    generatedApps.map((a) => [a.app, "github-tags", upstreamOf(a.tool)?.repo, a.tool.version]),
  );
  check(
    "la politique et le $schema generes sont relus par Renovate",
    [[...new Set(extract(versionManager, generated.src).map((g) => g.depType))], extract(CITED_VERSIONS, generated.src).map((g) => g.currentValue)],
    [["outil minor=auto major=pr", "outil minor=auto major=pr en pause"], [`v${JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")).version}`]],
  );
  const filePatterns = managers.flatMap((m) => m.managerFilePatterns ?? []);
  check(
    "le nom de fichier par defaut est celui que Renovate lit",
    filePatterns.length > 0 && filePatterns.every((p) => new RegExp(p.replace(/^\/|\/$/g, "")).test("manifest.yaml")),
    true,
  );

  const numericSrc = renderManifest(
    [
      {
        app: "grafana-interne",
        region: "osc-fr1",
        source: { repo: "exemple/grafana-scalingo", branch: "2024", sha: "e".repeat(40) },
        tool: { env: "GRAFANA_VERSION", version: "11.2", upstream: "grafana/grafana" },
      },
    ],
    "x",
  );
  const numeric = parse(numericSrc) as { apps: GeneratedApp[] };
  check(
    "une version ou une branche qui se lirait comme un nombre reste une chaine",
    [numeric.apps[0].tool.version, numeric.apps[0].source.branch, validate(numeric)],
    ["11.2", "2024", true],
  );
  const quotedGroups = (manager: CustomManager | undefined) => extract(manager, numericSrc).map((g) => g.currentValue);
  check(
    "Renovate lit la version et la branche quotees sans leurs guillemets",
    [quotedGroups(shaManager), quotedGroups(versionManager)],
    [["2024"], ["11.2"]],
  );

  const n8nSrc = renderManifest(
    [
      {
        app: "n8n-interne",
        region: "osc-fr1",
        source: { repo: "exemple/n8n-scalingo", branch: "oauth2", sha: "f".repeat(40) },
        tool: { env: "N8N_VERSION", version: "2.50.12", upstream: "n8n-io/n8n", datasource: "github-releases" },
      },
    ],
    "x",
  );
  check(
    "n8n : l'annotation porte github-releases, que Renovate lit avec la version",
    extract(versionManager, n8nSrc).map((g) => [g.datasource, g.packageName, g.currentValue]),
    [["github-releases", "n8n-io/n8n", "2.50.12"]],
  );

  const validated = run(fresh, "apply.ts", ["--validate", ...NEW_FLEET]);
  check("--validate accepte le manifeste genere, annotations comprises", [validated.status, /valide : 4 app\(s\)/.test(validated.output)], [0, true]);

  const schemaOf = (src: string) => /^# yaml-language-server: \$schema=(\S+)$/m.exec(src)?.[1];
  const untagged = sandbox();
  const untaggedRun = run(untagged, "init.ts", [...REGIONS, ...NEW_FLEET], { ...TOKEN, SCHEMA_TAG_MISSING: "1" }, INIT_FETCH);
  check(
    "sans tag publie, le $schema retombe sur main et init le dit",
    [untaggedRun.status, /\/main\/schema\/manifest\.schema\.json$/.test(schemaOf(readGenerated(untagged).src) ?? ""), /a epingler sur un tag/.test(untaggedRun.output)],
    [0, true, true],
  );

  const again = run(fresh, "init.ts", [...REGIONS, ...NEW_FLEET], TOKEN, INIT_FETCH);
  check(
    "un manifeste existant n'est pas ecrase, et rien n'est appele",
    [again.status, readGenerated(fresh).src === generated.src, again.calls],
    [1, true, []],
  );
  const filtered = run(fresh, "init.ts", [...REGIONS, ...NEW_FLEET, "--app", "alpha", "--force"], TOKEN, INIT_FETCH);
  check(
    "--force l'ecrase, --app filtre les apps sur leur nom",
    [filtered.status, readGenerated(fresh).manifest?.apps.map(appKey)],
    [0, ["osc-fr1/alpha-metabase"]],
  );

  const noRegionInit = run(sandbox(), "init.ts", NEW_FLEET, TOKEN, INIT_FETCH);
  check("sans --region, init s'arrete avant tout appel", [noRegionInit.status, /--region/.test(noRegionInit.output), noRegionInit.calls], [1, true, []]);
  const noAccess = run(sandbox(), "init.ts", [...REGIONS, ...NEW_FLEET], {}, INIT_FETCH);
  check("sans acces, init s'arrete avant tout appel", [noAccess.status, /Aucun acces configure/.test(noAccess.output), noAccess.calls], [1, true, []]);
  const down = sandbox();
  const downRun = run(down, "init.ts", [...REGIONS, ...NEW_FLEET], { ...TOKEN, OUTAGE: "1" }, INIT_FETCH);
  check("une region illisible fait echouer init sans rien ecrire", [downRun.status, listDir(join(down.root, "neuf"))], [1, null]);

  const viaProxy = sandbox();
  const proxied = run(viaProxy, "init.ts", [...REGIONS, ...NEW_FLEET, "--fgp", join(FIXTURES, "fgp.json")], { FGP_KEY: "cle-factice-des-tests" }, INIT_FETCH);
  const scalingoCalls = (calls: string[]) => calls.filter((l) => !l.includes("://raw.githubusercontent.com/"));
  check("derriere le proxy, chaque appel a Scalingo part vers lui", [proxied.status, allCallsTo(scalingoCalls(proxied.calls), "https://fgp.exemple.test")], [0, true]);
  check(
    "derriere le proxy, une base ne se lit qu'avec le blob de sauvegarde de son app",
    (readGenerated(viaProxy).manifest?.apps ?? []).map((a) => [a.app, a.database?.version ?? null]),
    [["alpha-metabase", "16.15.0-1"], ["beta-metabase", null], ["grafana-interne", null], ["zeta-metabase", null]],
  );
  check("et la commande suivante reprend --fgp", /--adopt .* --fgp \S+fgp\.json\n/.test(proxied.output), true);
  check(
    "derriere le proxy, le compte est illisible : dit une fois, aucune pause deduite",
    [proxied.output.split("Compte de l'acces illisible").length - 1, pausedApps(readGenerated(viaProxy).manifest)],
    [1, []],
  );

  console.log("\nVeille des runtimes et rebuild par age, contre un fetch simule");

  // Alpha seule est relevable, et sans fenetre de garde : ses deux minutes ne
  // tiendraient pas dans le delai d'un test. Sa sauvegarde reste exigee, et le
  // fetch simule ne sait pas en faire : un rebuild qui en demanderait une
  // serait interrompu.
  const RT = "osc-fr1/alpha-metabase";
  const sansAttenteAlpha = fixtureSrc.replace(
    "  - app: alpha-metabase\n    region: osc-fr1\n",
    "  - app: alpha-metabase\n    region: osc-fr1\n    settle:\n      window: 0\n",
  );
  const ilYa = (jours: number) => new Date(Date.now() - jours * 86_400_000).toISOString();
  // Les rebuilds par age ne partent que la nuit, en UTC : l'horloge du moteur
  // est figee a 3 h ou a midi, et les ages se comptent depuis elle.
  const aHeure = (h: number) => {
    const d = new Date();
    d.setUTCHours(h, 0, 0, 0);
    return d.toISOString();
  };
  const NUIT = aHeure(3);
  const MIDI = aHeure(12);
  const avant = (base: string, jours: number) => new Date(Date.parse(base) - jours * 86_400_000).toISOString();
  const inventaireJson = (alias25: string) => JSON.stringify(inventaire(alias25));
  const lockAvec = (edit: (alpha: Record<string, unknown>, apps: Record<string, Record<string, unknown>>) => void) => {
    const l = JSON.parse(lockFixture) as { apps: Record<string, Record<string, unknown>> };
    edit(l.apps[RT], l.apps);
    return JSON.stringify(l, null, 2) + "\n";
  };
  const passage = (args: string[], env: Record<string, string> = {}, lockSrc?: string) => {
    const b = sandbox();
    writeFileSync(join(b.fleet, "manifest.yaml"), sansAttenteAlpha);
    if (lockSrc) writeFileSync(join(b.fleet, "lock.json"), lockSrc);
    const out = run(b, "apply.ts", [...args, ...FLEET, "--out-dir", "../sortie"], {
      SCALINGO_API_TOKEN: "faux",
      REAL: JSON.stringify({ [RT]: { version: "v0.63.18", sha: "a".repeat(40) } }),
      JDK: "25.0.5.0.3",
      STACK_IMAGE: "scalingo/scalingo-24:v10",
      STACK_CURRENT: "scalingo/scalingo-24:v11",
      SYSTEM_PROPERTIES: "java.runtime.version=25\n",
      INVENTORY: inventaireJson("25.0.5.1"),
      UPSTREAM_INVENTORY: inventaireJson("25.0.5.1"),
      ...env,
    });
    const incidentFile = join(b.outDir, "incident.md");
    return {
      out,
      entry: loadLock(join(b.fleet, "lock.json")).apps[RT],
      incident: existsSync(incidentFile) ? readFileSync(incidentFile, "utf8") : "",
      deployments: out.calls.filter((l) => /^POST \S+\/deployments$/.test(l)).length,
      backups: out.calls.filter((l) => /backup/i.test(l)).length,
    };
  };
  const ligne = (incident: string, composant: string) =>
    incident
      .slice(incident.indexOf("## Runtimes"))
      .split("\n")
      .find((l) => l.startsWith("| [alpha-metabase]") && l.includes(`| ${composant} |`)) ?? null;

  const recent = passage(["--reconcile"]);
  check(
    "le releve consigne le build reussi : image de pile et JDK lus au journal",
    [recent.out.status, recent.entry.build, recent.deployments],
    [
      0,
      {
        deployment: "dep-alpha-metabase",
        version: "v0.63.18",
        stack: "scalingo/scalingo-24:v10",
        runtimes: [{ component: "jdk", name: "Azul Zulu OpenJDK", version: "25.0.5.0.3", buildpack: "Scalingo/buildpack-jvm-common" }],
      },
      0,
    ],
  );
  check(
    "le tableau de bord dit ce qu'un rebuild installerait, sans en faire une intervention",
    [
      /\| `25\.0\.5\.0\.3` \| `25\.0\.5\.1` \| \d{4}-\d{2}-\d{2} \| rebuild utile \|$/.test(ligne(recent.incident, "Azul Zulu OpenJDK") ?? ""),
      /\| `scalingo-24:v10` \| `scalingo-24:v11` \| \d{4}-\d{2}-\d{2} \| rebuild utile \|$/.test(ligne(recent.incident, "pile") ?? ""),
      /prevision du JDK|Heroku publie/.test(recent.incident),
      /1 app\(s\) qu'un rebuild mettrait a jour/.test(recent.out.output),
    ],
    [true, true, false, true],
  );

  const aJour = passage(["--reconcile"], { JDK: "25.0.5.1", STACK_CURRENT: "scalingo/scalingo-24:v10" });
  check(
    "un build qui installe deja ce qu'un rebuild installerait est a jour, et le passage dit qu'il a regarde",
    [
      / \| à jour \|$/.test(ligne(aJour.incident, "Azul Zulu OpenJDK") ?? ""),
      / \| à jour \|$/.test(ligne(aJour.incident, "pile") ?? ""),
      /Aucun rebuild utile : 2 composant\(s\) sur 2 confronte\(s\)/.test(aJour.out.output),
    ],
    [true, true, true],
  );

  const sauvegardee = lockAvec((alpha) => {
    alpha.backup = { id: "bkp-42", at: "2026-11-01T03:00:00.000Z" };
  });
  const vieux = passage(
    ["--reconcile"],
    { NOW: NUIT, DEPLOYED_AT: avant(NUIT, 10), JDK_AFTER: "25.0.5.1", STACK_IMAGE_AFTER: "scalingo/scalingo-24:v11" },
    sauvegardee,
  );
  check(
    "un build de plus de sept jours est refait a l'identique, sans sauvegarde ni ecriture de variable",
    {
      status: vieux.out.status,
      annonce: /alpha-metabase : rebuild a l'identique, build du \d{4}-\d{2}-\d{2}, vieux de 10 jours, v0\.63\.18 @ aaaaaaa/.test(vieux.out.output),
      deploiements: vieux.deployments,
      sauvegardes: vieux.backups,
      variables: vieux.out.calls.filter((l) => /^(POST|PATCH|PUT) \S+\/variables/.test(l)).length,
      backup: vieux.entry.backup,
      build: vieux.entry.build,
    },
    {
      status: 0,
      annonce: true,
      deploiements: 1,
      sauvegardes: 0,
      variables: 0,
      backup: { id: "bkp-42", at: "2026-11-01T03:00:00.000Z" },
      build: {
        deployment: "dep-alpha-metabase",
        version: "v0.63.18",
        stack: "scalingo/scalingo-24:v11",
        runtimes: [{ component: "jdk", name: "Azul Zulu OpenJDK", version: "25.0.5.1", buildpack: "Scalingo/buildpack-jvm-common" }],
      },
    },
  );
  check(
    "en plan, le rebuild est annonce sans rien ecrire",
    (() => {
      const plan = passage(["--reconcile", "--dry-run"], { NOW: NUIT, DEPLOYED_AT: avant(NUIT, 10) });
      return [plan.out.status, /rebuild a l'identique, build du/.test(plan.out.output), writeCalls(plan.out.calls)];
    })(),
    [0, true, []],
  );
  check(
    "hors reconciliation, un vieux build ne se refait pas",
    passage([], { NOW: NUIT, DEPLOYED_AT: avant(NUIT, 10) }).deployments,
    0,
  );
  const deJour = passage(["--reconcile"], { NOW: MIDI, DEPLOYED_AT: avant(MIDI, 10) });
  check(
    "hors de la plage de nuit, un vieux build attend, et le passage le dit",
    [deJour.deployments, /alpha-metabase : deja conforme, build du \d{4}-\d{2}-\d{2}, vieux de 10 jours, refait entre 0 h et 5 h UTC/.test(deJour.out.output)],
    [0, true],
  );
  const refNonLue = passage(["--reconcile"], {
    NOW: NUIT,
    DEPLOYED_AT: avant(NUIT, 10),
    REAL: JSON.stringify({ [RT]: { version: "v0.63.18", sha: "main" } }),
  });
  check("un commit deploye que le releve n'a pas lu n'est pas refait", refNonLue.deployments, 0);

  const manuel = passage(["--rebuild", "--app", "alpha"]);
  check(
    "--rebuild --app refait le build d'une app conforme sans attendre",
    [manuel.out.status, /alpha-metabase : rebuild a l'identique, demande par --rebuild/.test(manuel.out.output), manuel.deployments, manuel.backups],
    [0, true, 1, 0],
  );
  const parcEntier = passage(["--rebuild"]);
  check(
    "--rebuild sans --app est refuse avant tout appel",
    [parcEntier.out.status, /--rebuild referait le build de tout le parc/.test(parcEntier.out.output), parcEntier.out.calls],
    [1, true, []],
  );

  const rate = passage(["--reconcile"], { NOW: NUIT, DEPLOYED_AT: avant(NUIT, 10), CONTAINER: "crashed" }, sauvegardee);
  check(
    "un rebuild rate met en quarantaine, marquee rebuild, et le dit",
    {
      status: rate.out.status,
      rebuild: rate.entry.quarantine?.rebuild ?? null,
      cible: rate.entry.quarantine?.target ?? null,
      backup: rate.entry.backup,
      signale: /rebuild a l'identique en echec .*suspendus sur tout le parc/.test(rate.incident),
      liste: /cible v0\.63\.18 @ aaaaaaa, rebuilds par âge suspendus/.test(rate.incident),
    },
    {
      status: 1,
      rebuild: true,
      cible: { sha: "a".repeat(40), version: "v0.63.18" },
      backup: { id: "bkp-42", at: "2026-11-01T03:00:00.000Z" },
      signale: true,
      liste: true,
    },
  );
  const GAMMA = "osc-secnum-fr1/gamma-metabase";
  const suspendu = passage(
    ["--reconcile"],
    { NOW: NUIT, DEPLOYED_AT: avant(NUIT, 10) },
    lockAvec((_, apps) => {
      apps[GAMMA].quarantine = {
        target: { sha: (apps[GAMMA].source as { sha: string }).sha, version: "v0.63.18" },
        reason: "build-error",
        at: "2026-11-18T03:00:00.000Z",
        deploymentId: "dep-rate",
        rebuild: true,
      };
    }),
  );
  check(
    "un rebuild rate ailleurs dans le parc suspend tous les rebuilds par age, et le tableau de bord le dit",
    [
      suspendu.deployments,
      /Rebuilds par age suspendus : le dernier a echoue sur osc-secnum-fr1\/gamma-metabase/.test(suspendu.out.output),
      /alpha-metabase : deja conforme, build du .*, rebuilds par age suspendus/.test(suspendu.out.output),
      /Suspendu : le dernier a échoué sur osc-secnum-fr1\/gamma-metabase/.test(suspendu.incident),
    ],
    [0, true, true, true],
  );
  const orpheline = passage(
    ["--reconcile"],
    { NOW: NUIT, DEPLOYED_AT: avant(NUIT, 10) },
    lockAvec((alpha, apps) => {
      apps["osc-fr1/omega-metabase"] = {
        ...alpha,
        quarantine: { target: { sha: "a".repeat(40), version: "v0.63.18" }, reason: "build-error", at: "2026-11-18T03:00:00.000Z", deploymentId: "dep-rate", rebuild: true },
      };
    }),
  );
  check(
    "une entree orpheline en quarantaine de rebuild ne suspend rien : aucun deploiement ne la leverait",
    [orpheline.deployments, /suspendus/.test(orpheline.out.output)],
    [1, false],
  );
  const pendantSuspension = passage(
    ["--rebuild", "--app", "alpha"],
    {},
    lockAvec((_, apps) => {
      apps[GAMMA].quarantine = {
        target: { sha: (apps[GAMMA].source as { sha: string }).sha, version: "v0.63.18" },
        reason: "build-error",
        at: "2026-11-18T03:00:00.000Z",
        deploymentId: "dep-rate",
        rebuild: true,
      };
    }),
  );
  check("--rebuild --app passe outre la suspension, decision humaine", pendantSuspension.deployments, 1);

  // Le lock dit v0.63.18 alors que l'app tourne v0.64.0 sur une base deja
  // migree : un checkout local non tire. Sans releve, --rebuild la redescendait
  // sans sauvegarde.
  const enRetardSurLeReel = passage(["--rebuild", "--app", "alpha"], { REAL: JSON.stringify({ [RT]: { version: "v0.64.0", sha: "a".repeat(40) } }) });
  check(
    "--rebuild releve l'app d'abord : un lock en retard sur le reel ne la fait pas redescendre",
    [enRetardSurLeReel.deployments, /DESCENTE DE VERSION : METABASE_VERSION porte v0\.64\.0/.test(enRetardSurLeReel.out.output)],
    [0, true],
  );
  const sansAcces = (() => {
    const b = sandbox();
    const out = run(b, "apply.ts", ["--rebuild", "--app", "alpha", ...FLEET]);
    return [out.status, /Aucun acces configure/.test(out.output), out.calls];
  })();
  check("--rebuild sans acces a Scalingo est refuse avant tout appel", sansAcces, [1, true, []]);

  const enQuarantaineDeRebuild = lockAvec((alpha) => {
    alpha.backup = { id: "bkp-42", at: "2026-11-01T03:00:00.000Z" };
    alpha.build = { deployment: "dep-ancien", version: "v0.63.18", stack: "scalingo/scalingo-24:v10", runtimes: JDK_LU };
    alpha.quarantine = {
      target: { sha: "a".repeat(40), version: "v0.63.18" },
      reason: "build-error",
      at: "2026-11-18T03:00:00.000Z",
      deploymentId: "dep-alpha-metabase",
      rebuild: true,
    };
  });
  const levee = passage(["--rebuild", "--app", "alpha"], {
    REAL: JSON.stringify({ [RT]: { version: "v0.63.18", sha: "a".repeat(40), status: "build-error" } }),
    AFTER_STATUS: JSON.stringify({ "alpha-metabase": "success" }),
    DEPLOYMENTS: JSON.stringify({ [RT]: [{ id: "dep-alpha-metabase", status: "build-error" }, { id: "dep-ancien", status: "success" }] }),
  }, enQuarantaineDeRebuild);
  check(
    "--rebuild --app leve une quarantaine de rebuild, sans sauvegarde",
    [levee.out.status, /rebuild a l'identique, demande par --rebuild, sortie de quarantaine/.test(levee.out.output), levee.deployments, levee.backups, levee.entry.quarantine, levee.entry.backup],
    [0, true, 1, 0, null, { id: "bkp-42", at: "2026-11-01T03:00:00.000Z" }],
  );
  const sansSauvegardeAlpha = sansAttenteAlpha.replace(
    "  - app: alpha-metabase\n    region: osc-fr1\n",
    "  - app: alpha-metabase\n    region: osc-fr1\n    backup: not-available\n",
  );
  const monteeRatee = (() => {
    const b = sandbox();
    writeFileSync(join(b.fleet, "manifest.yaml"), sansSauvegardeAlpha.replace("version: v0.63.18\n\n  - app: beta-metabase", "version: v0.63.19\n\n  - app: beta-metabase"));
    writeFileSync(join(b.fleet, "lock.json"), enQuarantaineDeRebuild);
    run(b, "apply.ts", ["--reconcile", ...FLEET, "--out-dir", "../sortie"], {
      SCALINGO_API_TOKEN: "faux",
      REAL: JSON.stringify({ [RT]: { version: "v0.63.18", sha: "a".repeat(40), status: "build-error" } }),
      AFTER_STATUS: JSON.stringify({ "alpha-metabase": "build-error" }),
    });
    return loadLock(join(b.fleet, "lock.json")).apps[RT].quarantine;
  })();
  check(
    "une montee ratee sur une app en quarantaine de rebuild garde la suspension",
    [monteeRatee?.target.version, monteeRatee?.rebuild],
    ["v0.63.19", true],
  );

  // Le rebuild d'alpha passe, puis delta monte vers une version qui echoue :
  // c'est delta qui doit servir d'eclaireur, et son echec arreter la vague.
  const eclaireur = (() => {
    const b = sandbox();
    const monteeDelta = sansAttenteAlpha.replace(
      "    backup: not-available\n    source:\n      repo: exemple/metabase-scalingo\n      branch: main\n      # renovate: datasource=git-refs depName=exemple/metabase-scalingo\n      sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n    tool:\n      env: METABASE_VERSION\n      # renovate: datasource=github-releases depName=metabase/metabase\n      version: v0.63.18",
      "    backup: not-available\n    settle:\n      window: 0\n    source:\n      repo: exemple/metabase-scalingo\n      branch: main\n      # renovate: datasource=git-refs depName=exemple/metabase-scalingo\n      sha: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n    tool:\n      env: METABASE_VERSION\n      # renovate: datasource=github-releases depName=metabase/metabase\n      version: v0.63.19",
    );
    writeFileSync(join(b.fleet, "manifest.yaml"), monteeDelta);
    const out = run(b, "apply.ts", ["--reconcile", ...FLEET, "--out-dir", "../sortie"], {
      SCALINGO_API_TOKEN: "faux",
      NOW: NUIT,
      DEPLOYED_AT: avant(NUIT, 10),
      REAL: JSON.stringify({
        [RT]: { version: "v0.63.18", sha: "a".repeat(40) },
        "osc-secnum-fr1/delta-metabase": { version: "v0.63.18", sha: "a".repeat(40) },
      }),
      AFTER_STATUS: JSON.stringify({ "delta-metabase": "build-error" }),
    });
    return [
      monteeDelta !== sansAttenteAlpha,
      /alpha-metabase : rebuild a l'identique/.test(out.output),
      /Echec sur l'eclaireur, la vague s'arrete ici\./.test(out.output),
    ];
  })();
  check("un rebuild ne tient pas lieu d'eclaireur pour une montee", eclaireur, [true, true, true]);

  const enRetard = (jours: number) =>
    passage(["--reconcile"], {
      INVENTORY: inventaireJson("25.0.5.0.3"),
      UPSTREAM_HISTORY: JSON.stringify([
        { sha: "c".repeat(40), date: ilYa(jours), inventory: inventaire("25.0.5.1") },
        { sha: "d".repeat(40), date: ilYa(40), inventory: inventaire("25.0.5.0.3") },
      ]),
    });
  const longtemps = enRetard(12);
  check(
    "Scalingo en retard de plus de sept jours sur Heroku est une echeance",
    [
      /\*\*Scalingo\/buildpack-jvm-common\*\* : JDK 25 : Heroku publie 25\.0\.5\.1, Scalingo en est a 25\.0\.5\.0\.3, publie par Heroku le \d{4}-\d{2}-\d{2}, il y a 12 jours/.test(longtemps.incident),
      /<!-- etat: intervention -->/.test(longtemps.incident),
      / \| à jour \|$/.test(ligne(longtemps.incident, "Azul Zulu OpenJDK") ?? ""),
    ],
    [true, true, true],
  );
  const peu = enRetard(2);
  check(
    "un retard ordinaire reste au journal",
    [/Heroku publie/.test(peu.incident), /JDK 25 : Heroku publie 25\.0\.5\.1, Scalingo en est a 25\.0\.5\.0\.3, depuis le .*sous le seuil de 7 jours/.test(peu.out.output)],
    [false, true],
  );

  const muet = passage(["--reconcile"], { RAW_OUTAGE: "1" });
  check(
    "une source muette laisse une echeance, et la ligne dit sans verdict",
    [
      /system\.properties illisible, la prevision du JDK d'un rebuild n'a pas pu etre faite/.test(muet.incident),
      /<!-- etat: intervention -->/.test(muet.incident),
      / \| system\.properties illisible \| [^|]+ \| sans verdict \|$/.test(ligne(muet.incident, "Azul Zulu OpenJDK") ?? ""),
    ],
    [true, true, true],
  );
  const verdict = (env: Record<string, string>, lockSrc?: string) => {
    const p = passage(["--reconcile"], env, lockSrc);
    const runtimes = p.incident.slice(p.incident.indexOf("## Runtimes"));
    const row = runtimes.split("\n").find((l) => l.startsWith("| [alpha-metabase]") && !l.includes("| pile |")) ?? "";
    return { row: row.split("|").slice(2, -1).map((c) => c.trim()).filter((_, i) => i !== 3), heroku: /Heroku publie/.test(p.incident), intervention: /<!-- etat: intervention -->/.test(p.incident) };
  };
  const herokuEnAvance = {
    UPSTREAM_INVENTORY: inventaireJson("25.0.5.1"),
    UPSTREAM_HISTORY: JSON.stringify([
      { sha: "c".repeat(40), date: ilYa(30), inventory: inventaire("25.0.5.1") },
      { sha: "d".repeat(40), date: ilYa(60), inventory: inventaire("25.0.4.1") },
    ]),
  };
  check(
    "les gardes de la prevision disent chacune pourquoi elles se taisent",
    [
      verdict({ JDK_LINE: "-----> Installing OpenJDK 25... done" }).row,
      verdict({ JVM_DOWNLOAD: "https://github.com/Scalingo/gradle-buildpack.git" }).row,
      verdict({ JVM_DOWNLOAD: "https://github.com/Scalingo/buildpack-jvm-common" }).row,
      verdict({ JDK: "25.0.5.1", INVENTORY: inventaireJson("25.0.5.0.3"), UPSTREAM_INVENTORY: inventaireJson("25.0.5.0.3") }).row,
      verdict({ JVM_BRANCH: "v1..v2" }).row,
      verdict(
        { REAL: JSON.stringify({ [RT]: { version: "v0.63.18", sha: "main" } }) },
        // En quarantaine sur la cible : sinon le passage deploie la cible du
        // manifeste, et le lock retrouve un commit lisible.
        lockAvec((alpha) => {
          alpha.source = { repo: "exemple/metabase-scalingo", sha: "pas-un-sha" };
          alpha.quarantine = {
            target: { sha: "a".repeat(40), version: "v0.63.18" },
            reason: "build-error",
            at: "2026-11-18T03:00:00.000Z",
            deploymentId: "dep-rate",
          };
        }),
      ).row,
    ],
    [
      ["OpenJDK", "`25`", "version installée non écrite au journal", "sans verdict"],
      ["Azul Zulu OpenJDK", "`25.0.5.0.3`", "buildpack non suivi", "sans verdict"],
      ["Azul Zulu OpenJDK", "`25.0.5.0.3`", "référence du buildpack non écrite au journal", "sans verdict"],
      ["Azul Zulu OpenJDK", "`25.0.5.1`", "`25.0.5.0.3`", "à jour"],
      ["Azul Zulu OpenJDK", "`25.0.5.0.3`", "référence du buildpack illisible", "sans verdict"],
      ["Azul Zulu OpenJDK", "`25.0.5.0.3`", "commit déployé illisible", "sans verdict"],
    ],
  );
  const epingle = verdict({ JVM_BRANCH: "v189", INVENTORY: inventaireJson("25.0.4.1"), JDK: "25.0.4.1", ...herokuEnAvance });
  check("un buildpack epingle se prevoit a sa reference, et son retard sur Heroku est un choix", [epingle.row, epingle.heroku], [["Azul Zulu OpenJDK", "`25.0.4.1`", "`25.0.4.1`", "à jour"], false]);
  const surScalingo20 = verdict({
    STACK_NAME: "scalingo-20",
    STACK_IMAGE: "scalingo/scalingo-20:v15",
    STACK_CURRENT: "scalingo/scalingo-20:v15",
    JDK: "25.0.4.1",
    INVENTORY_20: JSON.stringify({ version_aliases: { "25": "25.0.4.1" }, artifacts: [artefact("25.0.4.1", ["heroku-20"])] }),
    INVENTORY: inventaireJson("25.0.5.1"),
    ...herokuEnAvance,
  });
  check(
    "scalingo-20 lit son inventaire fige, qui n'est pas un retard de Scalingo",
    [surScalingo20.row, surScalingo20.heroku],
    [["Azul Zulu OpenJDK", "`25.0.4.1`", "`25.0.4.1`", "à jour"], false],
  );
  const nonDate = verdict({ INVENTORY: inventaireJson("25.0.5.0.3"), UPSTREAM_INVENTORY: inventaireJson("25.0.5.1") });
  check("un retard etabli dont l'historique ne se lit pas reste une echeance", [nonDate.heroku, nonDate.intervention], [true, true]);
  const septJours = passage(["--reconcile"], {
    NOW: NUIT,
    INVENTORY: inventaireJson("25.0.5.0.3"),
    UPSTREAM_HISTORY: JSON.stringify([
      { sha: "c".repeat(40), date: avant(NUIT, 7), inventory: inventaire("25.0.5.1") },
      { sha: "d".repeat(40), date: avant(NUIT, 40), inventory: inventaire("25.0.5.0.3") },
    ]),
  });
  check("le seuil de retard est atteint a sept jours pile", /il y a 7 jours/.test(septJours.incident), true);
  const journalSansBuild = passage(["--reconcile"], { LOG_OUTAGE: "1" });
  check(
    "un journal illisible sans build connu ne fait pas disparaitre le JDK",
    [
      ligne(journalSansBuild.incident, "runtimes")?.includes("| journal du build illisible |") ?? false,
      /journal du build illisible, la prevision du JDK d'un rebuild n'a pas pu etre faite/.test(journalSansBuild.incident),
    ],
    [true, true],
  );
  const sansLigne = passage(["--reconcile"], { JDK_LINE: "" });
  check(
    "jvm-common sans ligne de JDK au journal se dit, un changement de format ne passe pas en silence",
    [ligne(sansLigne.incident, "JDK")?.includes("| ligne du JDK absente du journal |") ?? false, /ligne du JDK absente du journal de build/.test(sansLigne.incident)],
    [true, true],
  );
  const inventaireHostile = passage(["--reconcile"], {
    INVENTORY: JSON.stringify({ version_aliases: { "25": 25.1, "21": "21.0.13.1" }, artifacts: [null, "x", artefact("25.0.5.1")] }),
  });
  check(
    "un inventaire hostile n'emporte pas le rapport",
    [inventaireHostile.out.status, inventaireHostile.incident.includes("## Runtimes"), / \| sans verdict \|$/.test(ligne(inventaireHostile.incident, "Azul Zulu OpenJDK") ?? "")],
    [0, true, true],
  );

  const sansProps = passage(["--reconcile"], { SYSTEM_PROPERTIES: "" });
  check(
    "une app sans system.properties n'a pas de prevision, et ce n'est pas une echeance",
    [/ \| majeure non fixée par system\.properties \| [^|]+ \| sans verdict \|$/.test(ligne(sansProps.incident, "Azul Zulu OpenJDK") ?? ""), /prevision du JDK/.test(sansProps.incident)],
    [true, false],
  );

  const BUILD_CONNU = { deployment: "dep-alpha-metabase", version: "v0.63.18", stack: "scalingo/scalingo-24:v10", runtimes: JDK_LU };
  const BUILDPACKS_CONNUS = [{ repo: "Scalingo/buildpack-jvm-common", ref: null }, { repo: "Scalingo/metabase-buildpack", ref: null }];
  const connu = lockAvec((alpha) => {
    alpha.buildpacks = BUILDPACKS_CONNUS;
    alpha.build = BUILD_CONNU;
  });
  const journalMuet = passage(["--reconcile"], { LOG_OUTAGE: "1" }, connu);
  check(
    "un journal illisible au releve garde ce que le lock en savait",
    [journalMuet.entry.buildpacks, journalMuet.entry.build],
    [BUILDPACKS_CONNUS, BUILD_CONNU],
  );
  const buildRate = passage(["--reconcile"], { STACK_IMAGE: "scalingo/scalingo-24:v11", JDK: "25.0.5.1" }, connu);
  check("un build reussi releve remplace l'ancien", buildRate.entry.build?.runtimes?.[0]?.version, "25.0.5.1");
  const rateAuReleve = (() => {
    const b = sandbox();
    writeFileSync(join(b.fleet, "manifest.yaml"), sansAttenteAlpha);
    writeFileSync(join(b.fleet, "lock.json"), connu);
    run(b, "apply.ts", ["--reconcile", ...FLEET, "--out-dir", "../sortie"], {
      SCALINGO_API_TOKEN: "faux",
      REAL: JSON.stringify({ [RT]: { version: "v0.63.18", sha: "a".repeat(40), status: "build-error" } }),
      JDK: "25.0.5.1",
      STACK_IMAGE: "scalingo/scalingo-24:v11",
    });
    return loadLock(join(b.fleet, "lock.json")).apps[RT].build;
  })();
  check("un build rate n'entre jamais au lock : celui qui tourne reste consigne", rateAuReleve, BUILD_CONNU);
  const apresEchec = passage(
    ["--reconcile"],
    { REAL: JSON.stringify({ [RT]: { version: "v0.63.18", sha: "a".repeat(40), status: "build-error" } }) },
    lockAvec((alpha) => {
      alpha.build = { ...BUILD_CONNU, deployment: "dep-ancien" };
    }),
  );
  check("un echec posterieur au build en service se dit dans la colonne Dernier build", /\| avant le \d{4}-\d{2}-\d{2} \|/.test(ligne(apresEchec.incident, "Azul Zulu OpenJDK") ?? ""), true);
  const EN_PAUSE = "osc-fr1/beta-metabase";
  const pauseMuette = (() => {
    const b = sandbox();
    writeFileSync(join(b.fleet, "manifest.yaml"), sansAttenteAlpha);
    writeFileSync(
      join(b.fleet, "lock.json"),
      lockAvec((_, apps) => {
        apps[EN_PAUSE].buildpacks = BUILDPACKS_CONNUS;
        apps[EN_PAUSE].build = { ...BUILD_CONNU, deployment: "dep-beta-metabase" };
      }),
    );
    run(b, "apply.ts", ["--reconcile", ...FLEET, "--out-dir", "../sortie"], {
      SCALINGO_API_TOKEN: "faux",
      REAL: JSON.stringify({ [EN_PAUSE]: { version: "v0.63.18", sha: "a".repeat(40) } }),
      LOG_OUTAGE: "1",
    });
    const e = loadLock(join(b.fleet, "lock.json")).apps[EN_PAUSE];
    return [e.buildpacks, e.build?.runtimes];
  })();
  check("le releve d'une app en pause garde lui aussi ce qu'un journal illisible ne dit plus", pauseMuette, [BUILDPACKS_CONNUS, JDK_LU]);

  console.log("\nRebuild par age dans la machine a etats du deploiement");

  const APP_GAMMA = "osc-secnum-fr1/gamma-metabase";
  const APP_DELTA = "osc-secnum-fr1/delta-metabase";
  const ENV_RT = {
    SCALINGO_API_TOKEN: "faux",
    JDK: "25.0.5.0.3",
    STACK_IMAGE: "scalingo/scalingo-24:v10",
    STACK_CURRENT: "scalingo/scalingo-24:v11",
    SYSTEM_PROPERTIES: "java.runtime.version=25\n",
    INVENTORY: inventaireJson("25.0.5.1"),
    UPSTREAM_INVENTORY: inventaireJson("25.0.5.1"),
  };
  const TROIS_RELEVABLES = JSON.stringify({
    [RT]: { version: "v0.63.18", sha: "a".repeat(40) },
    [APP_GAMMA]: { version: "v0.63.18", sha: "b".repeat(40) },
    [APP_DELTA]: { version: "v0.63.18", sha: "a".repeat(40) },
  });
  const lances = (calls: string[]) =>
    calls.flatMap((l) => {
      const m = /^POST \S+\/apps\/([^/]+)\/deployments$/.exec(l);
      return m ? [m[1]] : [];
    });
  const sauvegardes = (calls: string[]) => calls.filter((l) => /backup/i.test(l)).length;
  const enSuite = (manifeste: string, lockSrc: string | null, passages: Array<{ args: string[]; env: Record<string, string> }>) => {
    const b = sandbox();
    writeFileSync(join(b.fleet, "manifest.yaml"), manifeste);
    if (lockSrc) writeFileSync(join(b.fleet, "lock.json"), lockSrc);
    return passages.map(({ args, env }) => {
      const out = run(b, "apply.ts", [...args, ...FLEET, "--out-dir", "../sortie"], { ...ENV_RT, ...env });
      return { out, lock: loadLock(join(b.fleet, "lock.json")) };
    });
  };

  const nuitVieille = { NOW: NUIT, DEPLOYED_AT: avant(NUIT, 10), REAL: TROIS_RELEVABLES };
  const [lance, reprise] = enSuite(sansAttenteAlpha, null, [
    { args: ["--reconcile", "--async"], env: nuitVieille },
    { args: ["--reconcile", "--async", "--resume"], env: { ...nuitVieille, TRIGGERED: "alpha-metabase", JDK_AFTER: "25.0.5.1" } },
  ]);
  check(
    "en --async, le passage de nuit lance un seul rebuild, l'eclaireur, sans sauvegarde",
    [lance.out.status, lances(lance.out.calls), sauvegardes(lance.out.calls), lance.lock.apps[RT].inflight?.rebuild, lance.lock.apps[APP_GAMMA].inflight ?? null],
    [0, ["alpha-metabase"], 0, true, null],
  );
  check(
    "la reprise conclut le rebuild, consigne le build, puis lance les deux suivants de front",
    [
      reprise.out.status,
      /Rebuild reussi, chaine de build saine/.test(reprise.out.output),
      reprise.lock.apps[RT].inflight ?? null,
      reprise.lock.apps[RT].build?.version,
      reprise.lock.apps[RT].build?.runtimes?.[0]?.version,
      lances(reprise.out.calls),
      sauvegardes(reprise.out.calls),
      reprise.lock.apps[APP_GAMMA].inflight?.rebuild,
      reprise.lock.apps[APP_DELTA].inflight?.rebuild,
    ],
    [0, true, null, "v0.63.18", "25.0.5.1", ["gamma-metabase", "delta-metabase"], 0, true, true],
  );

  const alphaMonte = sansAttenteAlpha.replace("version: v0.63.18\n\n  - app: beta-metabase", "version: v0.63.19\n\n  - app: beta-metabase");
  const [monteeEnVol] = enSuite(alphaMonte, null, [{ args: ["--reconcile", "--async"], env: nuitVieille }]);
  check(
    "aucun rebuild ne part a cote d'une montee qui attend son eclaireur",
    [monteeEnVol.out.status, monteeEnVol.lock.apps[RT].inflight?.step, monteeEnVol.lock.apps[RT].inflight?.rebuild ?? null, monteeEnVol.lock.apps[APP_GAMMA].inflight ?? null],
    [0, "backup", null, null],
  );

  const monteeCachee = passage(
    ["--reconcile"],
    { NOW: NUIT, DEPLOYED_AT: avant(NUIT, 10) },
    lockAvec((alpha) => {
      alpha.tool = { env: "METABASE_VERSION", version: "v0.63.17" };
      alpha.deployment = { id: "dep-alpha-metabase", status: "success", at: avant(NUIT, 10) };
    }),
  );
  check(
    "une variable posee sans build ne vaut pas montee : le releve garde la version servie, et la montee se fait avec sauvegarde",
    [
      /METABASE_VERSION porte v0\.63\.18, qu'aucun build n'a servi depuis dep-alpha-metabase : v0\.63\.17 gardee/.test(monteeCachee.out.output),
      /outil v0\.63\.17 -> v0\.63\.18/.test(monteeCachee.out.output),
      /rebuild a l'identique/.test(monteeCachee.out.output),
      monteeCachee.backups > 0,
      monteeCachee.deployments,
    ],
    [true, true, false, true, 1],
  );

  const variableBougee = passage(
    ["--reconcile"],
    { NOW: NUIT, DEPLOYED_AT: avant(NUIT, 10), REAL: JSON.stringify({ [RT]: { version: "v0.63.19", sha: "a".repeat(40) } }) },
    lockAvec((alpha) => {
      alpha.deployment = { id: "dep-alpha-metabase", status: "success", at: avant(NUIT, 10) };
      alpha.build = { deployment: "dep-alpha-metabase", version: "v0.63.18", stack: "scalingo/scalingo-24:v10", runtimes: JDK_LU };
    }),
  );
  check(
    "un rebuild n'ecrit jamais la variable, et ne part pas quand elle a bouge sans build",
    [variableBougee.deployments, variableBougee.out.calls.some((l) => /^(POST|PATCH) \S+\/variables/.test(l)), /METABASE_VERSION porte v0\.63\.19, pas la version du build en service/.test(variableBougee.out.output)],
    [0, false, true],
  );

  const sansCommit = passage(["--reconcile"], { NOW: NUIT, DEPLOYED_AT: avant(NUIT, 10), REAL: JSON.stringify({ [RT]: { version: "v0.63.18", sha: "main" } }) });
  check(
    "un build en service sans commit lisible n'est jamais refait, et l'app reste conforme",
    [sansCommit.out.status, sansCommit.deployments, /build en service sans commit lisible \(git_ref "main"\), rebuild impossible/.test(sansCommit.out.output), /non deployables 0/.test(sansCommit.out.output)],
    [0, 0, true, true],
  );

  const quarantaineDeRebuild = (deploymentId: string, version: string) =>
    lockAvec((alpha) => {
      alpha.backup = { id: "bkp-42", at: "2026-11-01T03:00:00.000Z" };
      alpha.build = { deployment: "dep-ancien", version, stack: "scalingo/scalingo-24:v10", runtimes: JDK_LU };
      alpha.quarantine = { target: { sha: "a".repeat(40), version: "v0.63.18" }, reason: "build-error", at: "2026-11-18T03:00:00.000Z", deploymentId, rebuild: true };
    });
  const deuxEchecs = passage(["--rebuild", "--app", "alpha"], {
    REAL: JSON.stringify({ [RT]: { version: "v0.63.18", sha: "a".repeat(40), status: "build-error" } }),
    AFTER_STATUS: JSON.stringify({ "alpha-metabase": "success" }),
    DEPLOYMENTS: JSON.stringify({ [RT]: [{ id: "dep-alpha-metabase", status: "build-error" }, { id: "dep-rate", status: "build-error" }, { id: "dep-ancien", status: "success" }] }),
  }, quarantaineDeRebuild("dep-rate", "v0.63.18"));
  check(
    "--rebuild --app leve encore la quarantaine quand un autre build a echoue depuis",
    [deuxEchecs.out.status, deuxEchecs.deployments, deuxEchecs.backups, deuxEchecs.entry.quarantine],
    [0, 1, 0, null],
  );
  const monteeRateeLevee = passage(["--rebuild", "--app", "alpha"], {
    REAL: JSON.stringify({ [RT]: { version: "v0.63.18", sha: "a".repeat(40), status: "build-error" } }),
    DEPLOYMENTS: JSON.stringify({ [RT]: [{ id: "dep-alpha-metabase", status: "build-error" }, { id: "dep-ancien", status: "success" }] }),
  }, quarantaineDeRebuild("dep-alpha-metabase", "v0.63.17"));
  check(
    "--rebuild ne leve pas la quarantaine d'une montee ratee : ce serait monter sans sauvegarde",
    [monteeRateeLevee.out.status, monteeRateeLevee.deployments, monteeRateeLevee.backups, /quarantaine d'une montee ratee, a lever par --force --app/.test(monteeRateeLevee.out.output), monteeRateeLevee.entry.quarantine?.rebuild],
    [0, 0, 0, true, true],
  );

  const enVolDepuisHier = lockAvec((alpha) => {
    alpha.inflight = {
      target: { sha: "a".repeat(40), version: "v0.63.18" },
      step: "deploy",
      since: avant(NUIT, 1),
      rollout: "",
      async: false,
      backups: [],
      deployment: { id: "dep-alpha-metabase", at: avant(NUIT, 1) },
      rebuild: true,
    };
  });
  const [verdictPerdu, verdictLu] = enSuite(sansAttenteAlpha, enVolDepuisHier, [
    { args: ["--reconcile"], env: { NOW: NUIT, DEPLOY_STATUS: "building", REAL: JSON.stringify({ [RT]: { version: "v0.63.18", sha: "a".repeat(40) } }) } },
    { args: ["--reconcile"], env: { NOW: NUIT, REAL: JSON.stringify({ [RT]: { version: "v0.63.18", sha: "a".repeat(40) } }) } },
  ]);
  check(
    "un rebuild dont le verdict se perd met l'app en quarantaine jusqu'au verdict de Scalingo",
    [verdictPerdu.out.status, verdictPerdu.lock.apps[RT].inflight ?? null, verdictPerdu.lock.apps[RT].quarantine?.reason, verdictPerdu.lock.apps[RT].quarantine?.rebuild, sauvegardes(verdictPerdu.out.calls)],
    [1, null, LOST_VERDICT, true, 0],
  );
  check(
    "le releve leve cette quarantaine quand Scalingo conclut le meme deploiement en succes",
    [verdictLu.out.status, verdictLu.lock.apps[RT].quarantine, lances(verdictLu.out.calls)],
    [0, null, []],
  );

  const pauseEnQuarantaine = passage(["--reconcile"], { NOW: NUIT, DEPLOYED_AT: avant(NUIT, 10) }, lockAvec((_, apps) => {
    apps["osc-fr1/beta-metabase"].quarantine = { target: { sha: "a".repeat(40), version: "v0.63.18" }, reason: "build-error", at: "2026-11-18T03:00:00.000Z", deploymentId: "dep-x", rebuild: true };
  }));
  check(
    "une app en pause en quarantaine de rebuild ne suspend pas les autres",
    [pauseEnQuarantaine.deployments, /suspendus/.test(pauseEnQuarantaine.out.output)],
    [1, false],
  );

  const derriereUnEchec = passage(["--reconcile"], {
    REAL: JSON.stringify({ [RT]: { version: "v0.63.18", sha: "a".repeat(40), status: "build-error" } }),
    DEPLOYMENTS: JSON.stringify({ [RT]: [{ id: "dep-alpha-metabase", status: "build-error" }, { id: "dep-ancien", status: "success" }] }),
  }, lockAvec((alpha) => {
    alpha.quarantine = { target: { sha: "a".repeat(40), version: "v0.63.18" }, reason: "build-error", at: "2026-11-18T03:00:00.000Z", deploymentId: "dep-alpha-metabase" };
  }));
  check(
    "le releve prend le build en service derriere un echec, sans en deviner la version",
    [derriereUnEchec.entry.build?.deployment, derriereUnEchec.entry.build?.version, derriereUnEchec.deployments],
    ["dep-ancien", null, 0],
  );

  const rebuildForce = (() => {
    const b = sandbox();
    const out = run(b, "apply.ts", ["--rebuild", "--force", "--app", "alpha", ...FLEET], { SCALINGO_API_TOKEN: "faux" });
    return [out.status, /choisis l'un des deux/.test(out.output), out.calls];
  })();
  check("--rebuild --force est refuse avant tout appel", rebuildForce, [1, true, []]);

  const monte = (manifeste: string, app: string, version = "v0.63.19") => {
    const start = manifeste.indexOf(`  - app: ${app}\n`);
    const at = manifeste.indexOf("version: v0.63.18", manifeste.indexOf("tool:", start));
    return manifeste.slice(0, at) + `version: ${version}` + manifeste.slice(at + "version: v0.63.18".length);
  };
  const enVolDe = (lock: { apps: Record<string, { inflight?: unknown }> }) => Object.keys(lock.apps).filter((k) => lock.apps[k].inflight).sort();

  const [, avecMontee] = enSuite(monte(sansAttenteAlpha, "gamma-metabase"), null, [
    { args: ["--reconcile", "--async"], env: nuitVieille },
    { args: ["--reconcile", "--async", "--resume"], env: { ...nuitVieille, TRIGGERED: "alpha-metabase" } },
  ]);
  check(
    "apres un rebuild reussi, aucun rebuild ne part a cote d'une montee eclaireur en vol",
    [/Rebuild reussi/.test(avecMontee.out.output), avecMontee.lock.apps[APP_GAMMA].inflight?.step, avecMontee.lock.apps[APP_GAMMA].inflight?.rebuild ?? null, avecMontee.lock.apps[APP_DELTA].inflight ?? null, lances(avecMontee.out.calls)],
    [true, "backup", null, null, []],
  );
  const [, monteeDerriere] = enSuite(monte(sansAttenteAlpha, "delta-metabase"), null, [
    { args: ["--reconcile", "--async"], env: nuitVieille },
    { args: ["--reconcile", "--async", "--resume"], env: { ...nuitVieille, TRIGGERED: "alpha-metabase" } },
  ]);
  check(
    "apres un rebuild reussi, une montee attend son eclaireur et ne part pas a cote d'un rebuild en vol",
    [monteeDerriere.lock.apps[APP_GAMMA].inflight?.rebuild, monteeDerriere.lock.apps[APP_DELTA].inflight ?? null, lances(monteeDerriere.out.calls)],
    [true, null, ["gamma-metabase"]],
  );

  const clone = (nom: string) =>
    `\n  - app: ${nom}\n    region: osc-secnum-fr1\n    backup: not-available\n    source:\n      repo: exemple/metabase-scalingo\n      branch: main\n` +
    `      # renovate: datasource=git-refs depName=exemple/metabase-scalingo\n      sha: ${"a".repeat(40)}\n    tool:\n      env: METABASE_VERSION\n` +
    `      # renovate: datasource=github-releases depName=metabase/metabase\n      version: v0.63.18\n`;
  const cinq = { ...nuitVieille, REAL: JSON.stringify({ ...JSON.parse(TROIS_RELEVABLES), "osc-secnum-fr1/epsilon-metabase": { version: "v0.63.18", sha: "a".repeat(40) }, "osc-secnum-fr1/zeta-metabase": { version: "v0.63.18", sha: "a".repeat(40) } }) };
  const [, plafond] = enSuite(sansAttenteAlpha.trimEnd() + "\n" + clone("epsilon-metabase") + clone("zeta-metabase"), null, [
    { args: ["--reconcile", "--async"], env: cinq },
    { args: ["--reconcile", "--async", "--resume"], env: { ...cinq, TRIGGERED: "alpha-metabase" } },
  ]);
  check("les rebuilds de front ne depassent jamais trois en vol", [enVolDe(plafond.lock).length, lances(plafond.out.calls).length], [3, 3]);

  const [, , eclaireurRate] = enSuite(sansAttenteAlpha, null, [
    { args: ["--reconcile", "--async"], env: nuitVieille },
    { args: ["--reconcile", "--async", "--resume"], env: { ...nuitVieille, TRIGGERED: "alpha-metabase" } },
    {
      args: ["--reconcile", "--async", "--resume"],
      env: { ...nuitVieille, TRIGGERED: "alpha-metabase,gamma-metabase,delta-metabase", AFTER_STATUS: JSON.stringify({ "gamma-metabase": "build-error" }) },
    },
  ]);
  check(
    "l'echec de l'eclaireur rebuild arrete la vague, meme quand un autre rebuild est parti de front",
    /echec sur l'eclaireur osc-secnum-fr1\/gamma-metabase/.test(eclaireurRate.out.output),
    true,
  );

  const gammaEnVol = lockAvec((_, apps) => {
    apps[APP_GAMMA].inflight = {
      target: { sha: "b".repeat(40), version: "v0.63.18" },
      step: "deploy",
      since: new Date(Date.now() - 60_000).toISOString(),
      rollout: "2026-11-01T00:00:00.000Z",
      async: true,
      backups: [],
      deployment: { id: "dep-gamma-metabase", at: new Date(Date.now() - 60_000).toISOString() },
    };
  });
  const [retenu, mene] = enSuite(sansAttenteAlpha, gammaEnVol, [
    { args: ["--rebuild", "--app", "alpha", "--async"], env: { REAL: TROIS_RELEVABLES, DEPLOY_STATUS: "building" } },
    { args: ["--reconcile", "--async", "--resume"], env: { REAL: TROIS_RELEVABLES } },
  ]);
  check(
    "une reprise mene le --rebuild --app qu'un vol precedent avait retenu",
    [lances(retenu.out.calls), retenu.lock.rollout?.rebuild ?? null, lances(mene.out.calls), mene.lock.apps[RT].inflight?.rebuild ?? null, sauvegardes(mene.out.calls)],
    [[], true, ["alpha-metabase"], true, 0],
  );

  check(
    "--rebuild --app sur une app en ecart est une montee ordinaire, avec sauvegarde, meme sous une ancienne quarantaine de rebuild",
    (() => {
      const b = sandbox();
      writeFileSync(join(b.fleet, "manifest.yaml"), monte(sansAttenteAlpha, "alpha-metabase"));
      writeFileSync(join(b.fleet, "lock.json"), lockAvec((alpha) => {
        alpha.quarantine = { target: { sha: "a".repeat(40), version: "v0.63.18" }, reason: "build-error", at: "2026-11-18T03:00:00.000Z", deploymentId: "dep-rate", rebuild: true };
      }));
      const out = run(b, "apply.ts", ["--rebuild", "--app", "alpha", ...FLEET, "--out-dir", "../sortie"], { ...ENV_RT, REAL: TROIS_RELEVABLES });
      return [lances(out.calls), /montee ratee/.test(out.output), sauvegardes(out.calls) > 0, loadLock(join(b.fleet, "lock.json")).apps[RT].tool.version];
    })(),
    [["alpha-metabase"], false, true, "v0.63.19"],
  );

  const [monteePerdue] = enSuite(sansAttenteAlpha, lockAvec((alpha) => {
    alpha.inflight = { ...(JSON.parse(enVolDepuisHier).apps[RT].inflight as Record<string, unknown>), rebuild: undefined };
  }), [{ args: ["--reconcile"], env: { NOW: NUIT, DEPLOY_STATUS: "building", REAL: JSON.stringify({ [RT]: { version: "v0.63.18", sha: "a".repeat(40) } }) } }]);
  check(
    "une montee dont le verdict se perd est interrompue sans quarantaine, et ne suspend aucun rebuild",
    [/INTERROMPU/.test(monteePerdue.out.output), monteePerdue.lock.apps[RT].inflight ?? null, monteePerdue.lock.apps[RT].quarantine],
    [true, null, null],
  );

  const [, verdictRelu] = enSuite(fixtureSrc, enVolDepuisHier, [
    { args: ["--reconcile"], env: { NOW: NUIT, DEPLOY_STATUS: "building", REAL: JSON.stringify({ [RT]: { version: "v0.63.18", sha: "a".repeat(40) } }) } },
    { args: ["--reconcile"], env: { NOW: NUIT, TRIGGERED: "alpha-metabase", CRASH: "1", REAL: JSON.stringify({ [RT]: { version: "v0.63.18", sha: "a".repeat(40) } }) } },
  ]);
  check(
    "un verdict perdu ne se leve pas sur le seul statut : la fenetre de garde relue confirme le crash",
    [verdictRelu.lock.apps[RT].quarantine?.rebuild, /constate au releve$/.test(verdictRelu.lock.apps[RT].quarantine?.reason ?? ""), lances(verdictRelu.out.calls)],
    [true, true, []],
  );

  const herite = passage(
    ["--reconcile"],
    { NOW: NUIT, DEPLOYED_AT: avant(NUIT, 10) },
    lockAvec((alpha) => {
      alpha.deployment = { id: "dep-alpha-metabase", status: "success", at: avant(NUIT, 10) };
    }),
  );
  check(
    "un lock d'avant ce champ n'atteste pas la version du build : aucun rebuild sans sauvegarde, une echeance le dit",
    [herite.deployments, herite.backups, herite.entry.build?.version, /version n'est pas attestee : aucun rebuild par age/.test(herite.out.output)],
    [0, 0, null, true],
  );

  const descenteApresRate = (() => {
    const b = sandbox();
    writeFileSync(join(b.fleet, "manifest.yaml"), monte(sansAttenteAlpha, "alpha-metabase", "v0.63.17"));
    writeFileSync(join(b.fleet, "lock.json"), lockAvec((alpha) => {
      alpha.backup = { id: "bkp-42", at: "2026-11-01T03:00:00.000Z" };
      alpha.deployment = { id: "dep-alpha-metabase", status: "build-error", at: avant(NUIT, 1) };
      alpha.build = { deployment: "dep-ancien", version: "v0.63.18", stack: "scalingo/scalingo-24:v10", runtimes: JDK_LU };
      alpha.quarantine = { target: { sha: "a".repeat(40), version: "v0.63.18" }, reason: "build-error", at: "2026-11-18T03:00:00.000Z", deploymentId: "dep-alpha-metabase", rebuild: true };
    }));
    const out = run(b, "apply.ts", ["--reconcile", ...FLEET, "--out-dir", "../sortie"], {
      ...ENV_RT,
      REAL: JSON.stringify({ [RT]: { version: "v0.63.18", sha: "a".repeat(40), status: "build-error" } }),
      DEPLOYMENTS: JSON.stringify({ [RT]: [{ id: "dep-alpha-metabase", status: "build-error" }, { id: "dep-ancien", status: "success" }] }),
    });
    return [lances(out.calls), sauvegardes(out.calls), /DESCENTE DE VERSION : METABASE_VERSION porte v0\.63\.18, le manifeste demande v0\.63\.17/.test(out.output)];
  })();
  check("apres un rebuild rate, le controle de descente juge le build en service, pas le dernier deploiement", descenteApresRate, [[], 0, true]);

  check(
    "une variable changee sans build est une derive, et une echeance le dit",
    [/DERIVE, METABASE_VERSION changee sans build/.test(variableBougee.out.output), /un build fait hors de l'outil construirait v0\.63\.19 sans sauvegarde/.test(variableBougee.out.output)],
    [true, true],
  );

  const planAvecMontees = (() => {
    const b = sandbox();
    writeFileSync(join(b.fleet, "manifest.yaml"), monte(monte(sansAttenteAlpha, "gamma-metabase"), "delta-metabase"));
    const out = run(b, "apply.ts", ["--reconcile", "--dry-run", ...FLEET, "--out-dir", "../sortie"], { ...ENV_RT, ...nuitVieille });
    return [/rebuild a l'identique/.test(out.output), /1 app\(s\) restantes, menees 3 de front/.test(out.output)];
  })();
  check("en plan, un rebuild ne tient pas lieu d'eclaireur : la premiere montee le reste", planAvecMontees, [true, true]);

  check(
    "le tableau de bord conseille --rebuild --app pour une quarantaine qui suspend les rebuilds",
    /se lève par `--rebuild --app`, sans sauvegarde, quand sa cible est le build en service/.test(monteeRateeLevee.incident),
    true,
  );
} finally {
  for (const root of sandboxes) rmSync(root, { recursive: true, force: true });
}


console.log(
  `\n${passed} verification(s) passee(s), ${failures} echec(s).\n`,
);
process.exit(failures > 0 ? 1 : 0);
