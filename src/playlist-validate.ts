import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { readAsset } from "./assets.js";
import { validatePlaylistWriteSemantics } from "./generated/playlist-write-semantics.js";
import { lintPlaylistPages, type LintFinding } from "./playlist-lint.js";
import { ExitCode } from "./exit-codes.js";
import { isAdSlotPage } from "./playlist-authoring.js";
import { CliError, makeProblem } from "./problems.js";
import { pageScreensIssue, playlistTransitionIssue } from "./playlist-write-validation.js";
import { declaresFields, templateIssues, withFieldStandIns } from "./playlist-template-check.js";

/**
 * Local validation compiles the canonical generated playlist write schema.
 * The schema accepts ordinary pages and ad-slot pages. It is not reimplemented here.
 */
function buildValidators() {
  const asset = "playlist-write-v2.schema.json" as const;
const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats.default(ajv);
const schema = JSON.parse(readAsset(asset).toString("utf8"));
const validate = ajv.compile(schema);
// Route diagnostics to the selected tagged branch. This changes only error
// presentation: the unmodified canonical validator above decides validity.
const diagnosticSchema = structuredClone(schema);
// The page union has no tag on the ordinary branch, so select the branch by the
// adslot tag; otherwise every ordinary-page error drags in the adslot branch's.
const pageUnion = diagnosticSchema.$defs.PlaylistPageWriteV2;
if (Array.isArray(pageUnion?.oneOf) && diagnosticSchema.$defs.AdslotPageWrite && diagnosticSchema.$defs.PlaylistPageWrite) {
  delete pageUnion.oneOf;
  pageUnion.if = { type: "object", properties: { type: { const: "adslot" } }, required: ["type"] };
  pageUnion.then = { $ref: "#/$defs/AdslotPageWrite" };
  pageUnion.else = { $ref: "#/$defs/PlaylistPageWrite" };
}
for (const definition of Object.values(diagnosticSchema.$defs) as Array<Record<string, any>>) {
  if (!Array.isArray(definition.oneOf)) continue;
  const branches = definition.oneOf.map((item: { $ref?: string }) => item.$ref?.startsWith("#/$defs/") ? diagnosticSchema.$defs[item.$ref.slice(8)] : undefined);
  if (branches.some((branch: any) => !branch?.properties)) continue;
  for (const key of Object.keys(branches[0].properties)) {
    const tags = branches.map((branch: any) => branch.required?.includes(key) && branch.properties[key]?.enum?.length === 1 ? branch.properties[key].enum[0] : undefined);
    if (tags.every((tag: unknown) => typeof tag === "string") && new Set(tags).size === branches.length) {
      definition.type = "object";
      definition.discriminator = { propertyName: key };
      break;
    }
  }
}
const diagnosticAjv = new Ajv2020({ allErrors: true, strict: true, discriminator: true });
addFormats.default(diagnosticAjv);
const diagnose = diagnosticAjv.compile(diagnosticSchema);
return { validate, diagnose };

 }
let compiled: ReturnType<typeof buildValidators> | undefined;
/** Compile the canonical schema once per process. */
function cached(): ReturnType<typeof buildValidators> {
  return compiled ??= buildValidators();
}
export const PLAYLIST_SERVER_CHECKS = ["reference authorization and readiness", "media durations", "DNS and remote availability"];

/**
 * Cross-field checks for an ad-bearing document that the canonical schema
 * cannot express. They run only on a document that already passed that schema,
 * and the server remains the authority.
 */
function adslotPageIssues(pages: unknown[]): Array<{ path: string; message: string }> {
  const issues: Array<{ path: string; message: string }> = [];
  const adslots = pages.reduce<number>((count, page) => count + (isAdSlotPage(page) ? 1 : 0), 0);
  if (adslots > 16) {
    issues.push({ path: "/pages", message: "must contain at most 16 adslot pages so player lookahead stays bounded" });
  }
  const ordinaryUnscheduled = pages.some((page) => !isAdSlotPage(page)
    && (typeof page !== "object" || page === null || !Object.hasOwn(page, "visibility")));
  if (!ordinaryUnscheduled) {
    issues.push({ path: "/pages", message: "must retain at least one ordinary page with no visibility rule as the ad-slot fallback" });
  }
  return issues;
}

export function playlistIssues(value: unknown): Array<{ path: string; message: string }> {
  // A template's tokens stand for values the schema would refuse: check the rest
  // with stand-ins, then the token rules.
  if (declaresFields(value)) {
    const issues = playlistDocumentIssues(withFieldStandIns(value));
    return issues.length ? issues : templateIssues(value);
  }
  return playlistDocumentIssues(value);
}
function playlistDocumentIssues(value: unknown): Array<{ path: string; message: string }> {
  const pages = value !== null && typeof value === "object" && !Array.isArray(value)
    && "pages" in value && Array.isArray(value.pages) ? value.pages : undefined;
  const adslot = pages?.some(isAdSlotPage) === true;
  const { validate, diagnose } = cached();
  if (!validate(value)) {
    diagnose(value);
    const errors = diagnose.errors ?? validate.errors ?? [];
    // Discriminator branches produce many irrelevant errors; retain actionable
    // leaf issues, deduplicated, while the canonical schema remains authoritative.
    const issues = errors.filter((error) => error.keyword !== "oneOf" && error.keyword !== "anyOf" && error.keyword !== "if").map((error) => ({
      path: error.instancePath + (error.keyword === "additionalProperties" ? `/${String(error.params.additionalProperty).replaceAll("~", "~0").replaceAll("/", "~1")}` : error.keyword === "required" ? `/${String(error.params.missingProperty)}` : ""),
      message: error.keyword === "false schema" && /\/then\/properties\/(major|params)\/false schema$/.test(error.schemaPath)
        ? "belongs to the card instance; send only its UID"
        : error.keyword === "additionalProperties" && error.instancePath.endsWith("/enter") ? "unsupported entry field; keep only type and optional stagger (player timing is fixed)" : error.message ?? "does not match the canonical playlist schema",
    }));
    return [...new Map(issues.map((issue) => [`${issue.path}:${issue.message}`, issue])).values()];
  }
  // The schema cannot express a transition's cross-field rules (a stinger's hang_ms is at most
  // 60% of its duration_ms), so the shared authoring validator runs on a document that passed it.
  const transitionIssues = (pages ?? []).flatMap((page, index) => {
    if (!page || typeof page !== "object" || Array.isArray(page) || isAdSlotPage(page)) return [];
    const issue = playlistTransitionIssue((page as Record<string, unknown>).transition);
    if (!issue) return [];
    const suffix = issue.path.map((key) => `/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");
    return [{ path: `/pages/${index}/transition${suffix}`, message: issue.message }];
  });
  if (transitionIssues.length) return transitionIssues;
  // The schema takes any audience for visibility.screens; a page's rule is over tags and screen ids, and the
  // generated checks predate it, so a page bounded by its screens alone is not the no-op they refuse.
  const screens = (pages ?? []).map((page) => page !== null && typeof page === "object" && !Array.isArray(page)
    ? ((page as Record<string, unknown>).visibility as Record<string, unknown> | undefined)?.screens : undefined);
  const screenIssues = screens.flatMap((rule, index) => {
    const issue = rule === undefined ? undefined : pageScreensIssue(rule);
    return issue ? [{ path: `/pages/${index}/visibility/screens${issue.path.map((key) => `/${key}`).join("")}`, message: issue.message }] : [];
  });
  const semantic = validatePlaylistWriteSemantics(value).filter((issue) => {
    // Remove this exception when the pinned validator supports shared corner anchors.
    // Toolbar capacity decides which cards appear on each display, never whether the page is valid.
    if (issue.message === "a page holds one corner or chip card per corner" && /^\/pages\/\d+\/primitives\/\d+\/anchor$/.test(issue.path)) return false;
    const page = /^\/pages\/(\d+)\/visibility$/.exec(issue.path);
    return !(page && screens[Number(page[1])] !== undefined && issue.message === "an always-visible page must omit visibility");
  });
  return [...screenIssues, ...semantic, ...(adslot && pages ? adslotPageIssues(pages) : [])];
}
export function assertPlaylistValid(value: unknown): void {
  const errors = playlistIssues(value);
  if (errors.length) throw new CliError(makeProblem("usage_error", "Playlist is not valid", 400,
    `Local canonical validation found ${errors.length} issue(s). Fix the reported JSON paths before uploading or publishing.`, { errors }), ExitCode.Usage);
}
export function playlistLint(value: unknown): LintFinding[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const pages = (value as { pages?: unknown }).pages;
  return Array.isArray(pages) ? lintPlaylistPages(pages) : [];
}
