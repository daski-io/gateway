import { randomBytes } from "node:crypto";
import { getAddress, recoverMessageAddress, type Hex } from "viem";
import type { Pool } from "../db/pool.js";
import { artifactPayloadHash, canonicalHash } from "./canonical.js";
import type { StandardRailConfig } from "./config.js";
import { signEnvelope } from "./signing.js";
import type {
  ProviderAssetQueryResponseV1,
  ProviderServicingAdmissionV1,
  ProviderWalletActionGrantV1,
  SignedEnvelope,
  StandardListing,
  WalletAuthorizationTransport,
} from "./types.js";
import { utf8Hash, ZERO_HASH } from "./walletAuthorization.js";
import type { StandardWalletStore } from "./walletStore.js";
import { discardResponseBody, readBoundedJsonResponse } from "./boundedJson.js";
import { withFederationPermit } from "./federationPermit.js";
import { eligibleProvidersForPayer } from "./assetEligibility.js";

export interface ActiveServicing {
  admissionEnvelope: SignedEnvelope<ProviderServicingAdmissionV1>;
  admissionHash: Hex;
  listing: Pick<StandardListing, "providerControlProfile">;
}

function exact(value: unknown, keys: readonly string[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid provider response");
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error("invalid provider response");
  }
}

export class StandardAssetFederation {
  private readonly activeAdmissions = new Map<string, SignedEnvelope<ProviderServicingAdmissionV1>>();
  private admissionWrites = 0;

  constructor(
    private readonly pool: Pool,
    private readonly config: StandardRailConfig,
    private readonly chainId: number,
    private readonly wallet: StandardWalletStore,
    private readonly providerFetch: (
      listing: Pick<StandardListing, "providerControlProfile">,
      endpoint: string,
      init: RequestInit,
    ) => Promise<Response>,
    private readonly providerReputation?: (providerAgentId: string) => Promise<unknown>,
    private readonly permitPool: Pool = pool,
  ) {}

  /**
   * Bumped after this replica commits a servicing admission change. A
   * provider's current admission names the control profile its listings use,
   * so the local commerce check keys its memo on this counter.
   */
  get admissionVersion(): number {
    return this.admissionWrites;
  }

  async activateAdmissions(options: { readOnly?: boolean } = {}): Promise<void> {
    const grouped = new Map<string, Array<SignedEnvelope<ProviderServicingAdmissionV1>>>();
    for (const admission of this.config.manifest.servicingAdmissions) {
      const values = grouped.get(admission.payload.providerAgentId) ?? [];
      values.push(admission);
      grouped.set(admission.payload.providerAgentId, values);
    }
    const allCurrent = await this.pool.query<{ canonical_admission: SignedEnvelope<ProviderServicingAdmissionV1> }>(
      "SELECT canonical_admission FROM standard_provider_servicing_admissions WHERE current");
    for (const row of allCurrent.rows) {
      const active = row.canonical_admission;
      if (!grouped.get(active.payload.providerAgentId)?.some(item => canonicalHash(item) === canonicalHash(active))) {
        throw Object.assign(new Error("Current servicing admission is absent from the marketplace manifest"), { code: "SERVICING_CURRENT_ADMISSION_MISSING" });
      }
    }
    for (const [providerAgentId, admissions] of grouped) {
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          `standard:servicing-admission:${providerAgentId}`,
        ]);
        // Every admission writer must hold the advisory lock above (the guard
        // triggers take it for any row that becomes or stays current; a write
        // that only clears one must take it itself, as this method does), so
        // this read needs no row lock. One
        // would give the transaction an id, and its commit would hold the
        // advisory lock until a WAL flush. A pass that changes nothing must
        // not wait on storage: /health/live and wallet asset requests take the
        // same lock, and storage write stalls have lasted from 15 s
        // (2026-10-13) to two minutes (2026-12-22).
        const current = await client.query<{
          admission_hash: Buffer;
          canonical_admission: SignedEnvelope<ProviderServicingAdmissionV1>;
        }>(
          `SELECT admission_hash,canonical_admission
             FROM standard_provider_servicing_admissions
            WHERE provider_agent_id=$1 AND current=true`,
          [providerAgentId],
        );
        let active: SignedEnvelope<ProviderServicingAdmissionV1> | null = current.rows[0]?.canonical_admission ?? null;
        if (active && !admissions.some(item => canonicalHash(item) === canonicalHash(active!))) {
          throw Object.assign(new Error("Current servicing admission is absent from the marketplace manifest"), { code: "SERVICING_CURRENT_ADMISSION_MISSING" });
        }
        const desired = await client.query<{ target_epoch: string }>(
          "SELECT target_epoch FROM standard_asset_action_targets WHERE provider_agent_id=$1", [providerAgentId]);
        const initialEpoch = active?.payload.actionCatalogEpoch ?? Math.min(...admissions.map(item => item.payload.actionCatalogEpoch));
        // Carried future artifacts and restored variables never activate state.
        // The authenticated durable target is authoritative after bootstrap.
        const ceiling = Number(desired.rows[0]?.target_epoch ?? initialEpoch);
        if (options.readOnly) {
          if (!active) active = admissions.find(item => item.payload.actionCatalogEpoch === 1 &&
            item.payload.servicingProfileEpoch === 1 && item.payload.previousAdmissionHash === ZERO_HASH) ?? null;
          if (!active) throw Object.assign(new Error("Initial servicing admission is absent"), { code: "SERVICING_GENESIS_MISSING" });
          await client.query("COMMIT");
          this.activeAdmissions.set(providerAgentId, active);
          continue;
        }
        let wrote = false;
        if (!desired.rows[0]) {
          await client.query(`INSERT INTO standard_asset_action_targets(provider_agent_id,target_epoch)
            VALUES($1,$2) ON CONFLICT(provider_agent_id) DO NOTHING`, [providerAgentId, ceiling]);
        }
        for (const admission of admissions.sort((left, right) =>
          left.payload.actionCatalogEpoch - right.payload.actionCatalogEpoch)) {
          if (admission.payload.actionCatalogEpoch > ceiling) continue;
          const admissionHash = canonicalHash(admission);
          if (active && canonicalHash(active) === admissionHash) continue;
          if (active && admission.payload.actionCatalogEpoch <= active.payload.actionCatalogEpoch) {
            if (admission.payload.actionCatalogEpoch === active.payload.actionCatalogEpoch) {
              throw new Error("Servicing admission epoch conflicts with the activated admission");
            }
            continue;
          }
          if (
            (!active && (admission.payload.actionCatalogEpoch !== 1 || admission.payload.servicingProfileEpoch !== 1 ||
              admission.payload.previousAdmissionHash !== ZERO_HASH)) ||
            (active && (
              admission.payload.actionCatalogEpoch !== active.payload.actionCatalogEpoch + 1 ||
              admission.payload.previousAdmissionHash !== canonicalHash(active)
            ))
          ) throw new Error("Servicing admission chain is invalid");
          await client.query(
            `UPDATE standard_provider_servicing_admissions SET current=false
              WHERE provider_agent_id=$1 AND current=true`,
            [providerAgentId],
          );
          await client.query(
            `INSERT INTO standard_provider_servicing_admissions
              (provider_agent_id,admission_hash,profile_hash,canonical_admission,current,valid_before)
             VALUES ($1,$2,$3,$4,true,to_timestamp($5))
             ON CONFLICT (admission_hash) DO UPDATE SET current=true,
               canonical_admission=EXCLUDED.canonical_admission,
               valid_before=EXCLUDED.valid_before`,
            [providerAgentId, Buffer.from(admissionHash.slice(2), "hex"),
              Buffer.from(admission.payload.providerControlProfileHash.slice(2), "hex"),
              admission, admission.payload.validBefore],
          );
          active = admission;
          wrote = true;
        }
        if (!active || !admissions.some((item) => canonicalHash(item) === canonicalHash(active!))) {
          throw Object.assign(new Error("Current servicing admission is absent from the marketplace manifest"), { code: "SERVICING_CURRENT_ADMISSION_MISSING" });
        }
        await client.query("COMMIT");
        if (wrote) this.admissionWrites += 1;
        this.activeAdmissions.set(providerAgentId, active);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally { client.release(); }
    }
  }

  async targetStatus(providerAgentId: string) {
    const [target, current] = await Promise.all([
      this.pool.query<{ target_epoch: string; request_id: string | null }>(
        "SELECT target_epoch,request_id FROM standard_asset_action_targets WHERE provider_agent_id=$1", [providerAgentId]),
      this.pool.query<{ canonical_admission: SignedEnvelope<ProviderServicingAdmissionV1>; admission_hash: Buffer }>(
        "SELECT canonical_admission,admission_hash FROM standard_provider_servicing_admissions WHERE provider_agent_id=$1 AND current", [providerAgentId]),
    ]);
    const observed = current.rows[0];
    const currentEpoch = observed?.canonical_admission.payload.actionCatalogEpoch ?? null;
    const targetEpoch = target.rows[0] ? Number(target.rows[0].target_epoch) : currentEpoch;
    return { providerAgentId, targetEpoch, currentEpoch, requestId: target.rows[0]?.request_id ?? null,
      currentAdmissionHash: observed ? `0x${observed.admission_hash.toString("hex")}` : null,
      status: currentEpoch !== null && targetEpoch === currentEpoch ? "ACTIVE" : "PENDING" };
  }

  async setTarget(raw: { requestId: string; providerAgentId: string; expectedEpoch: number; targetEpoch: number }) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("INVALID_ASSET_ACTION_TARGET");
    const { requestId, providerAgentId, expectedEpoch, targetEpoch } = raw;
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(requestId) || !/^(0|[1-9][0-9]{0,77})$/.test(providerAgentId) ||
        !Number.isSafeInteger(expectedEpoch) || expectedEpoch < 0 ||
        !Number.isSafeInteger(targetEpoch) || targetEpoch < 1) throw new Error("INVALID_ASSET_ACTION_TARGET");
    if (!this.config.manifest.servicingAdmissions.some(item =>
      item.payload.providerAgentId === providerAgentId && item.payload.actionCatalogEpoch === targetEpoch)) {
      throw new Error("ASSET_ACTION_TARGET_NOT_CARRIED");
    }
    const requestHash = canonicalHash(raw);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`asset-target-request:${requestId}`]);
      const replay = await client.query<{ request_hash: string; response: Record<string, unknown> }>(
        "SELECT request_hash,response FROM standard_asset_action_target_requests WHERE request_id=$1", [requestId]);
      if (replay.rows[0]) {
        if (replay.rows[0].request_hash !== requestHash) throw new Error("ASSET_TARGET_REQUEST_ID_REUSED");
        await client.query("COMMIT"); return replay.rows[0].response;
      }
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`standard:servicing-admission:${providerAgentId}`]);
      await client.query("SELECT standard_touch_release_guard($1)", [`standard:servicing-admission:${providerAgentId}`]);
      const desired = await client.query<{ target_epoch: string }>(
        "SELECT target_epoch FROM standard_asset_action_targets WHERE provider_agent_id=$1 FOR UPDATE", [providerAgentId]);
      const current = await client.query<{ epoch: string }>(
        `SELECT canonical_admission->'payload'->>'actionCatalogEpoch' AS epoch
          FROM standard_provider_servicing_admissions WHERE provider_agent_id=$1 AND current`, [providerAgentId]);
      const previous = Number(desired.rows[0]?.target_epoch ?? current.rows[0]?.epoch ?? 0);
      if (previous !== expectedEpoch || targetEpoch < previous || targetEpoch < Number(current.rows[0]?.epoch ?? 0)) {
        throw new Error("ASSET_ACTION_TARGET_CONFLICT");
      }
      await client.query(`INSERT INTO standard_asset_action_targets(provider_agent_id,target_epoch,request_id)
        VALUES($1,$2,$3) ON CONFLICT(provider_agent_id) DO UPDATE
        SET target_epoch=EXCLUDED.target_epoch,request_id=EXCLUDED.request_id,updated_at=now()`,
        [providerAgentId,targetEpoch,requestId]);
      const response = { providerAgentId, requestId, targetEpoch, status: "PENDING" };
      await client.query("INSERT INTO standard_asset_action_target_requests(request_id,request_hash,response) VALUES($1,$2,$3)",
        [requestId,requestHash,response]);
      await client.query("COMMIT");
      return response;
    } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
    finally { client.release(); }
  }

  async listAssets(args: {
    payer: string;
    providerAgentId: string | null;
    limit: number;
    cursor: string | null;
    authorization: WalletAuthorizationTransport;
  }) {
    const walletRequest = { providerAgentId: args.providerAgentId, limit: args.limit, cursor: args.cursor };
    // Only the payer proven by the signed authorization may be queried or federated for.
    const { payer, authorizationHash: walletHash } = await this.wallet.consume({
      payer: args.payer,
      authorization: args.authorization,
      action: "list-assets",
      request: walletRequest,
    });
    await this.activateAdmissions({ readOnly: true });
    // Providers to federate to: those with a qualifying order by this payer
    // and those whose signed owner swap names this payer (spec C1).
    const ids = await eligibleProvidersForPayer(
      this.pool, payer, args.providerAgentId, this.config.abuse.federationMaxProviders,
    );
    const responses: Array<Record<string, unknown>> = [];
    responses.push(...await Promise.all(ids.map(async (providerAgentId) => {
      try {
        return await withFederationPermit({
          pool: this.permitPool,
          providerAgentId,
          providerLimit: this.config.abuse.federationPerProviderConcurrency,
          globalLimit: this.config.abuse.federationGlobalConcurrency,
          timeoutMs: this.config.dispatchTimeoutMs,
          work: () => this.queryProvider({
            providerAgentId,
            payer,
            request: { limit: args.limit, cursor: args.cursor },
            walletHash,
            authorization: args.authorization,
          }),
        });
      } catch {
        return { providerAgentId, availability: "unavailable", assets: [], nextCursor: null };
      }
    })));
    return {
      providers: responses,
      warning: responses.some((item) => item.availability === "unavailable")
        ? { code: "ASSET_PROVIDERS_PARTIALLY_UNAVAILABLE" }
        : null,
    };
  }

  carriedServicing(providerAgentId: string, admissionHash: Hex): ActiveServicing | null {
    const admissionEnvelope = this.config.manifest.servicingAdmissions.find(item =>
      item.payload.providerAgentId === providerAgentId && canonicalHash(item) === admissionHash);
    if (!admissionEnvelope) return null;
    const controlProfile = this.config.manifest.providerControlProfiles.find(item =>
      canonicalHash(item) === admissionEnvelope.payload.providerControlProfileHash);
    return controlProfile ? { admissionEnvelope, admissionHash, listing: { providerControlProfile: controlProfile } } : null;
  }

  activeServicing(providerAgentId: string): ActiveServicing | null {
    const now = Math.floor(Date.now() / 1_000);
    const admissionEnvelope = this.activeAdmissions.get(providerAgentId);
    // An admission takes effect from its validFrom and does not expire: its
    // validBefore is informational.
    if (!admissionEnvelope || !admissionEnvelope.payload.servicingEnabled ||
      admissionEnvelope.payload.validFrom > now) return null;
    const controlProfile = this.config.manifest.providerControlProfiles.find((item) =>
      item.payload.providerAgentId === providerAgentId &&
      canonicalHash(item) === admissionEnvelope.payload.providerControlProfileHash
    );
    return controlProfile ? {
      admissionEnvelope,
      admissionHash: canonicalHash(admissionEnvelope),
      listing: { providerControlProfile: controlProfile },
    } : null;
  }

  private async queryProvider(args: {
    providerAgentId: string;
    payer: Hex;
    request: { limit: number; cursor: string | null };
    walletHash: Hex;
    authorization: WalletAuthorizationTransport;
  }): Promise<Record<string, unknown>> {
    const active = this.activeServicing(args.providerAgentId);
    if (!active) return { providerAgentId: args.providerAgentId, availability: "not-admitted", assets: [], nextCursor: null };
    try {
      await this.consumeFederationRate(args.providerAgentId);
      const grant = await this.createGrant(active, args);
      const response = await this.providerFetch(
        active.listing,
        active.listing.providerControlProfile.payload.assetQueryUrl,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ request: args.request, authorization: args.authorization, grant }),
          signal: AbortSignal.timeout(active.listing.providerControlProfile.payload.timeoutMs),
          redirect: "error",
        },
      );
      if (!response.ok) {
        await discardResponseBody(response);
        throw new Error("provider unavailable");
      }
      const envelope = await readBoundedJsonResponse(
        response,
        active.listing.providerControlProfile.payload.maxResponseBytes,
      ) as SignedEnvelope<ProviderAssetQueryResponseV1>;
      const payload = await this.verifyResponse(active, grant, envelope, args);
      return {
        providerAgentId: args.providerAgentId,
        availability: "available",
        reputation: this.providerReputation ? await this.providerReputation(args.providerAgentId) : null,
        assets: payload.assets,
        nextCursor: payload.nextCursor,
      };
    } catch {
      return { providerAgentId: args.providerAgentId, availability: "unavailable", assets: [], nextCursor: null };
    }
  }

  private async consumeFederationRate(providerAgentId: string): Promise<void> {
    for (const bucket of [
      {
        key: `standard-federation:provider:${providerAgentId}`,
        maximum: this.config.abuse.federationPerProviderPerMinute,
      },
      {
        key: "standard-federation:global",
        maximum: this.config.abuse.federationGlobalPerMinute,
      },
    ]) {
      const result = await this.pool.query<{ request_count: number }>(
        `INSERT INTO rate_limit_buckets(bucket_key,window_started_at,request_count)
         VALUES ($1,now(),1) ON CONFLICT (bucket_key) DO UPDATE SET
           window_started_at=CASE WHEN rate_limit_buckets.window_started_at<=now()-interval '1 minute'
             THEN now() ELSE rate_limit_buckets.window_started_at END,
           request_count=CASE WHEN rate_limit_buckets.window_started_at<=now()-interval '1 minute'
             THEN 1 ELSE rate_limit_buckets.request_count+1 END RETURNING request_count`,
        [bucket.key],
      );
      if ((result.rows[0]?.request_count ?? bucket.maximum + 1) > bucket.maximum) {
        throw new Error("federation rate limited");
      }
    }
  }

  private async createGrant(
    active: ActiveServicing,
    args: { providerAgentId: string; payer: Hex; request: unknown; walletHash: Hex;
      authorization: WalletAuthorizationTransport },
  ): Promise<SignedEnvelope<ProviderWalletActionGrantV1>> {
    const now = Math.floor(Date.now() / 1_000);
    const profile = active.listing.providerControlProfile.payload;
    return signEnvelope({
      artifactType: "ProviderWalletActionGrantV1",
      environment: this.config.environment,
      chainId: this.chainId,
      audience: profile.providerAudience,
      signerKeyId: "gateway-lifecycle",
      account: this.config.signers.artifact("gateway-lifecycle").account,
      issuedAt: now,
      validBefore: now + 300,
      payload: {
        payer: args.payer,
        providerAgentId: args.providerAgentId,
        serviceId: ZERO_HASH,
        actionHash: utf8Hash("list-assets"),
        methodHash: utf8Hash("POST"),
        absoluteResourceUriHash: args.authorization.message.absoluteResourceUriHash,
        requestHash: canonicalHash(args.request),
        walletAuthorizationHash: args.walletHash,
        providerControlProfileHash: active.admissionEnvelope.payload.providerControlProfileHash,
        servicingAdmissionHash: active.admissionHash,
        servicingProfileEpoch: active.admissionEnvelope.payload.servicingProfileEpoch,
        actionCatalogHash: ZERO_HASH,
        actionCatalogSchemaHash: ZERO_HASH,
        actionCatalogEpoch: 0,
        actionDefinitionHash: ZERO_HASH,
        gatewayAudienceHash: utf8Hash(this.config.gatewayAudience),
        providerAudienceHash: utf8Hash(profile.providerAudience),
        grantNonce: `0x${randomBytes(32).toString("hex")}`,
      },
    });
  }

  private async verifyResponse(
    active: ActiveServicing,
    grant: SignedEnvelope<ProviderWalletActionGrantV1>,
    envelope: SignedEnvelope<ProviderAssetQueryResponseV1>,
    args: { providerAgentId: string; payer: Hex; request: unknown; walletHash: Hex },
  ): Promise<ProviderAssetQueryResponseV1> {
    exact(envelope, ["artifactType", "schemaVersion", "environment", "chainId", "audience",
      "signerKeyId", "issuedAt", "validBefore", "payload", "signature"]);
    const profile = active.listing.providerControlProfile.payload;
    const now = Math.floor(Date.now() / 1_000);
    if (
      envelope.artifactType !== "ProviderAssetQueryResponseV1" ||
      envelope.schemaVersion !== 1 || envelope.issuedAt > now + 30 ||
      envelope.issuedAt >= envelope.validBefore || envelope.validBefore - envelope.issuedAt > 60 ||
      envelope.environment !== this.config.environment || envelope.chainId !== this.chainId ||
      envelope.audience !== this.config.gatewayAudience || envelope.signerKeyId !== profile.assetResponseKeyId ||
      envelope.validBefore <= now || envelope.validBefore > grant.validBefore
    ) throw new Error("invalid provider response");
    const recovered = await recoverMessageAddress({
      message: { raw: artifactPayloadHash(envelope as unknown as Record<string, unknown> & { signature?: Hex }) },
      signature: envelope.signature,
    });
    const payload = envelope.payload;
    exact(payload, ["providerAgentId", "payer", "assets", "nextCursor", "responseNonce",
      "requestHash", "walletAuthorizationHash", "grantHash", "providerControlProfileHash",
      "servicingAdmissionHash", "servicingProfileEpoch"]);
    if (
      getAddress(recovered) !== getAddress(profile.assetResponseKey) ||
      payload.providerAgentId !== args.providerAgentId || payload.payer !== args.payer ||
      payload.requestHash !== canonicalHash(args.request) || payload.walletAuthorizationHash !== args.walletHash ||
      payload.grantHash !== artifactPayloadHash(
        grant as unknown as Record<string, unknown> & { signature?: Hex },
      ) ||
      payload.providerControlProfileHash !== active.admissionEnvelope.payload.providerControlProfileHash ||
      payload.servicingAdmissionHash !== active.admissionHash ||
      payload.servicingProfileEpoch !== active.admissionEnvelope.payload.servicingProfileEpoch ||
      !(payload.nextCursor === null || (typeof payload.nextCursor === "string" &&
        payload.nextCursor.length >= 4 && payload.nextCursor.length <= 4096)) ||
      !/^0x[0-9a-fA-F]{64}$/.test(payload.responseNonce) || !Array.isArray(payload.assets) ||
      payload.assets.length > 100 || payload.assets.some((asset) => {
        try { exact(asset, ["providerAssetId", "serviceSlug", "type", "identifier", "status",
          "createdAt", "expiresAt"]); } catch { return true; }
        return !/^[0-9a-f-]{36}$/.test(asset.providerAssetId) ||
          [asset.serviceSlug, asset.type, asset.identifier, asset.status, asset.createdAt]
            .some((value) => typeof value !== "string" || value.length > 256) ||
          !(asset.expiresAt === null || (typeof asset.expiresAt === "string" && asset.expiresAt.length <= 64));
      })
    ) throw new Error("invalid provider response");
    return payload;
  }
}
