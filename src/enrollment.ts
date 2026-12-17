import type { DataRegion, EnrollmentIntent } from "./adapters/protocol.js";
import {
  assertCredentialOrigin,
  assertSignIn,
  preserveLogSocket,
  readConfigFile,
  sameCredential,
  withConfigLock,
  writeConfigAtomic,
  type ConfigFs,
  type EnrollmentInstallation,
  type ResolvedConfig,
  type ScreenRigConfig,
} from "./config.js";
import { isValidIdempotencyKey, newIdempotencyKey, randomPrefixedId } from "./ids.js";
import { OAUTH_CLIENT_ID } from "./oauth.js";
import { CliError, configError } from "./problems.js";

/** Refusals a resume cannot fix; 408, 409, 410 and 429 keep the pending enrollment. */
const DEFINITE_ENROLL_REFUSALS = new Set([400, 403, 404, 422]);

export interface EnrollmentCredential {
  /** The grant's first access token. */
  token: string;
  oauth: { refreshToken: string; refreshExpiresAt?: number; identity: boolean };
  projectId?: string;
  projectName?: string;
  agentId?: string;
  identityToken?: string;
  organizationId?: string;
  organizationName?: string;
}

export interface EnrollmentState {
  clientId: string;
  idempotencyKey: string;
  installation?: EnrollmentInstallation;
  /** Exactly one of `email` or `agentidClaim` is set. */
  email?: string;
  /** AgentID claim code redeemed in place of a contact email. */
  agentidClaim?: string;
  projectName?: string;
  organization?: string;
  dataRegion?: DataRegion;
  /** Enrollment purpose, fixed for the lifetime of one pending enrollment. */
  intent?: EnrollmentIntent;
  /** Website setup code (upper-case XXXX-XXXX), fixed for the lifetime of one pending enrollment. */
  setupCode?: string;
  credentialFormat: "oauth";
}

export interface EnrollmentRuntime {
  fs: ConfigFs;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
}

/**
 * Resolve a durable credential exactly once across concurrent CLI processes.
 * The callback owns the wire contract and is supplied by the command layer.
 */
export async function ensureCredential(options: {
  resolved: ResolvedConfig;
  runtime: EnrollmentRuntime;
  enroll: (state: EnrollmentState) => Promise<EnrollmentCredential>;
  installed?: (config: ScreenRigConfig) => void;
  verify: (token: string, projectId?: string) => Promise<void>;
  /** Exact validated, trimmed contact address for a new or pending enrollment. */
  enrollmentEmail?: string;
  /** Exact AgentID claim code redeemed in place of a contact email. */
  enrollmentAgentIdClaim?: string;
  /** Organization name fixed for the lifetime of one pending enrollment. */
  enrollmentOrganization?: string;
  /** Data region of the organization this enrollment creates; fixed with the organization for a pending enrollment. */
  enrollmentDataRegion?: DataRegion;
  /**
   * Enrollment purpose for a new enrollment; a pending enrollment keeps the
   * intent it was created with, and a changed one is rejected rather than
   * silently mutating the request behind the same idempotency key.
   */
  enrollmentIntent?: EnrollmentIntent;
  /**
   * Normalized website setup code for a new enrollment. A pending enrollment
   * keeps the code it was created with, and a changed or added one is rejected
   * for the same reason as a changed intent.
   */
  enrollmentSetupCode?: string;
  enrollmentName?: string;
  newInstallation?: () => EnrollmentInstallation;
  generateClientId?: () => string;
  generateIdempotencyKey?: () => string;
}): Promise<ResolvedConfig> {
  const { runtime, resolved } = options;
  if (resolved.token && !resolved.enrollment) {
    return resolved;
  }
  const enrolled = await withConfigLock(
    resolved.configPath,
    runtime.fs,
    { sleep: runtime.sleep, now: () => runtime.now().getTime() },
    async () => {
      const current = await readConfigFile(resolved.configPath, runtime.fs);
      if (current?.service_client || current?.login?.id !== resolved.login?.id) {
        throw configError("The stored sign-in changed before enrollment. Check screenrig agent status.");
      }
      if (!current?.token && (current?.oauth || current?.identity_token)) {
        throw configError("This config already holds a sign-in. Run screenrig project list or use another --config to enroll.");
      }
      // A peer can have obtained the token while this invocation waited
      // for the lock. Check the pending request before using that token.
      if (resolved.enrollment && (current?.enrollment || !current?.token)
        && current?.enrollment?.idempotency_key !== resolved.enrollment.idempotency_key) {
        throw configError("The pending enrollment changed. Check screenrig agent status.");
      }
      if (current?.enrollment && current.api_url.replace(/\/+$/, "") !== resolved.apiUrl) {
        throw configError("Pending enrollment is bound to a different API URL.");
      }
      const existingEnrollment = current?.enrollment;
      if (existingEnrollment?.email && options.enrollmentEmail && existingEnrollment.email !== options.enrollmentEmail) {
        throw configError("Pending enrollment is bound to a different contact email. Resume it without changing --email.");
      }
      if (existingEnrollment?.agentid_claim && options.enrollmentAgentIdClaim
        && existingEnrollment.agentid_claim !== options.enrollmentAgentIdClaim) {
        throw configError("Pending enrollment is bound to a different AgentID claim. Resume it without changing --agentid-claim, or discard it with agent enroll --force.");
      }
      if (existingEnrollment?.email && options.enrollmentAgentIdClaim) {
        throw configError("Pending enrollment redeems a contact email, not an AgentID claim. Resume it without --agentid-claim, or discard it with agent enroll --force.");
      }
      if (existingEnrollment?.agentid_claim && options.enrollmentEmail) {
        throw configError("Pending enrollment redeems an AgentID claim, not a contact email. Resume it without --email, or discard it with agent enroll --force.");
      }
      if (existingEnrollment?.installation && options.enrollmentName && options.enrollmentName !== existingEnrollment.installation.name) {
        throw configError("Pending enrollment has a different name. Resume without --name or start over with --force.");
      }
      if (existingEnrollment && options.enrollmentIntent && (existingEnrollment.intent ?? "signage") !== options.enrollmentIntent) {
        throw configError("Pending enrollment is bound to a different purpose. Resume it without changing --intent, or discard it with agent enroll --force.");
      }
      if (existingEnrollment && options.enrollmentSetupCode !== undefined
        && existingEnrollment.setup_code !== options.enrollmentSetupCode) {
        throw configError(existingEnrollment.setup_code
          ? "Pending enrollment is bound to a different setup code. Resume it without changing --setup-code, or discard it with agent enroll --force."
          : "Pending enrollment was started without a setup code. Resume it without --setup-code, or discard it with agent enroll --force.");
      }
      const email = existingEnrollment?.email ?? options.enrollmentEmail;
      const agentidClaim = existingEnrollment?.agentid_claim ?? options.enrollmentAgentIdClaim;
      if (existingEnrollment && options.enrollmentOrganization !== undefined && existingEnrollment.organization !== options.enrollmentOrganization) {
        throw configError("Pending enrollment is bound to a different organization. Resume without changing --organization.");
      }
      if (existingEnrollment && options.enrollmentDataRegion !== undefined && existingEnrollment.data_region !== options.enrollmentDataRegion) {
        throw configError("Pending enrollment is bound to a different data region. Resume without changing --data-region, or discard it with agent enroll --force.");
      }
      if (current?.token) {
        if (resolved.token || !current.enrollment) assertSignIn(current, resolved.signInKey);
        assertCredentialOrigin(current, resolved.apiUrl, current.api_url);
        if (!resolved.token && current.enrollment) options.installed?.(current);
        return {
          ...resolved,
          token: current.token,
          projectId: current.project_id,
          projectName: current.project_name,
          organizationId: current.organization_id,
          organizationName: current.organization_name,
          identityToken: current.identity_token,
          agentId: current.agent_id,
          enrollment: current.enrollment,
          lastAgent: current.last_agent,
          source: { ...resolved.source, token: "config" as const },
        };
      }
      if ((email === undefined) === (agentidClaim === undefined)) {
        throw configError("Enrollment requires exactly one of --email ADDRESS or --agentid-claim CODE. Run screenrig agent enroll --email ADDRESS --organization NAME or screenrig agent enroll --agentid-claim CODE --organization NAME.");
      }
      const intent = existingEnrollment ? existingEnrollment.intent : options.enrollmentIntent;
      const setupCode = existingEnrollment?.setup_code ?? options.enrollmentSetupCode;
      const projectName = existingEnrollment?.project_name;
      const organization = existingEnrollment ? existingEnrollment.organization : options.enrollmentOrganization;
      const dataRegion = existingEnrollment ? existingEnrollment.data_region : options.enrollmentDataRegion;
      // Only the oauth format is issued: a pending enrollment that did not ask for it starts again under a new key.
      const enrollment = {
        ...(existingEnrollment?.credential_format === "oauth" ? existingEnrollment : {
          ...(options.newInstallation ? { installation: options.newInstallation() } : {}),
          client_id: (options.generateClientId ?? (() => randomPrefixedId("cli", 32)))(),
          idempotency_key: (options.generateIdempotencyKey ?? newIdempotencyKey)(),
        }),
        credential_format: "oauth" as const,
        ...(email !== undefined ? { email } : {}),
        ...(agentidClaim !== undefined ? { agentid_claim: agentidClaim } : {}),
        ...(projectName !== undefined ? { project_name: projectName } : {}),
        ...(organization !== undefined ? { organization } : {}),
        ...(dataRegion !== undefined ? { data_region: dataRegion } : {}),
        ...(intent ? { intent } : {}),
        ...(setupCode !== undefined ? { setup_code: setupCode } : {}),
      };
      if (!/^cli_[A-Za-z0-9_-]{43}$/.test(enrollment.client_id)) {
        throw configError("Enrollment client state is invalid.");
      }
      if (!isValidIdempotencyKey(enrollment.idempotency_key)) {
        throw configError("Enrollment idempotency state is invalid.");
      }
      const pending: ScreenRigConfig = preserveLogSocket(current, {
        api_url: resolved.apiUrl,
        enrollment,
        updated_at: runtime.now().toISOString(),
      });
      await writeConfigAtomic(resolved.configPath, pending, runtime.fs);
      let credential: Awaited<ReturnType<typeof options.enroll>>;
      try {
        credential = await options.enroll({
        clientId: enrollment.client_id,
        idempotencyKey: enrollment.idempotency_key,
        ...(enrollment.installation ? { installation: enrollment.installation } : {}),
        ...(enrollment.email !== undefined ? { email: enrollment.email } : {}),
        ...(enrollment.agentid_claim !== undefined ? { agentidClaim: enrollment.agentid_claim } : {}),
        ...(enrollment.project_name !== undefined ? { projectName: enrollment.project_name } : {}),
        ...(enrollment.organization !== undefined ? { organization: enrollment.organization } : {}),
        ...(enrollment.data_region !== undefined ? { dataRegion: enrollment.data_region } : {}),
        ...(enrollment.intent ? { intent: enrollment.intent } : {}),
        ...(enrollment.setup_code !== undefined ? { setupCode: enrollment.setup_code } : {}),
        credentialFormat: enrollment.credential_format,
        });
      } catch (error) {
        // A refusal settles this attempt only. An earlier request under the
        // same key may have succeeded before its response was lost.
        if (existingEnrollment?.idempotency_key !== enrollment.idempotency_key && error instanceof CliError
          && (error.problem.code === "feature_unavailable" || DEFINITE_ENROLL_REFUSALS.has(error.problem.status))) {
          const { enrollment: _refused, ...rest } = current ?? { api_url: resolved.apiUrl };
          await writeConfigAtomic(resolved.configPath, { ...rest, api_url: resolved.apiUrl }, runtime.fs);
        }
        throw error;
      }
      if (!credential.token || credential.token.trim() !== credential.token) {
        throw configError("Enrollment returned an invalid credential.");
      }
      const config: ScreenRigConfig = preserveLogSocket(current, {
        api_url: resolved.apiUrl,
        token: credential.token,
        ...(credential.projectId ? { project_id: credential.projectId } : {}),
        ...(credential.projectName ? { project_name: credential.projectName } : {}),
        ...(credential.agentId ? { agent_id: credential.agentId } : {}),
        ...(credential.identityToken ? { identity_token: credential.identityToken } : {}),
        ...(credential.organizationId ? { organization_id: credential.organizationId } : {}),
        ...(credential.organizationName ? { organization_name: credential.organizationName } : {}),
        oauth: {
          issuer: new URL(resolved.apiUrl).origin,
          client_id: OAUTH_CLIENT_ID,
          refresh_token: credential.oauth.refreshToken,
          ...(credential.oauth.refreshExpiresAt !== undefined ? { refresh_expires_at: credential.oauth.refreshExpiresAt } : {}),
          identity: credential.oauth.identity,
        },
        enrollment,
        updated_at: runtime.now().toISOString(),
      });
      await writeConfigAtomic(resolved.configPath, config, runtime.fs);
      options.installed?.(config);
      return {
        ...resolved,
        token: credential.token,
        projectId: credential.projectId,
        projectName: credential.projectName,
        agentId: credential.agentId,
        identityToken: credential.identityToken,
        organizationId: credential.organizationId,
        organizationName: credential.organizationName,
        enrollment,
        source: { ...resolved.source, token: "config" as const },
      };
    },
  );

  if (!enrolled.token || !enrolled.enrollment) {
    return enrolled;
  }
  await options.verify(enrolled.token, enrolled.projectId);
  return withConfigLock(
    enrolled.configPath,
    runtime.fs,
    { sleep: runtime.sleep, now: () => runtime.now().getTime() },
    async () => {
      const current = await readConfigFile(enrolled.configPath, runtime.fs);
      // Verification may have refreshed this grant, or a peer may have
      // finished verifying it. Keep the latest token only for this project.
      if (!current?.token || !sameCredential(current.token, enrolled.token) || current.project_id !== enrolled.projectId
        || (current.enrollment && current.enrollment.idempotency_key !== enrolled.enrollment?.idempotency_key)) {
        throw configError("Enrollment state changed before verification cleanup.");
      }
      assertCredentialOrigin(current, enrolled.apiUrl, current.api_url);
      const { enrollment: _verified, ...verified } = current;
      if (current.enrollment) await writeConfigAtomic(enrolled.configPath, verified, runtime.fs);
      const { enrollment: _cleared, ...complete } = enrolled;
      return { ...complete, token: current.token, identityToken: current.identity_token };
    },
  );
}
