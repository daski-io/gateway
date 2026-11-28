import type { Hex } from "viem";
import type { Pool } from "../db/pool.js";

/**
 * Gateway eligibility for a payer's owner-only reads and actions with a
 * provider (spec C1): a paid order by the payer with that provider, OR a
 * provider-signed owner swap naming the payer. The union is additive and
 * anchored to the original order; nothing about that order changes.
 *
 * A paid order is one in a post-deposit state that carries deposit evidence.
 * The state alone does not prove payment: LEGAL_HOLD is also reached before
 * any deposit, for instance when the payer cancels the authorization on chain,
 * and NOT_SETTLED is only ever reached by an order proven unpaid, so it is
 * not a post-deposit state at all. Every order that reaches DEPOSIT_FINAL
 * carries the deposit evidence hash, so the column is what proves the payment.
 * A swap counts only while its anchor order carries that evidence too, so a
 * swap recorded against an unpaid anchor grants nothing.
 */
export const POST_DEPOSIT_STATES = [
  "RELEASE_FINAL", "DISPATCH_STARTED", "DISPATCHED", "DISPATCH_AMBIGUOUS",
  "FULFILLED", "PROVIDER_FAILED", "INPUT_REQUIRED", "LEGAL_HOLD",
] as const;

/** Whether a stored order is a paid order that can anchor owner eligibility. */
export function isPaidOwnerOrder(row: { state: string; deposit_evidence_hash: Buffer | null }): boolean {
  return row.deposit_evidence_hash !== null &&
    (POST_DEPOSIT_STATES as readonly string[]).includes(row.state);
}

export async function isPayerEligibleForProvider(
  pool: Pick<Pool, "query">,
  payer: Hex,
  providerAgentId: string,
): Promise<boolean> {
  const eligible = await pool.query(
    `SELECT 1 FROM standard_orders WHERE lower(payer)=$1 AND provider_agent_id=$2
        AND state = ANY($3::text[]) AND deposit_evidence_hash IS NOT NULL
     UNION ALL
     SELECT 1 FROM standard_provider_owner_swaps s JOIN standard_orders anchor ON anchor.order_id=s.order_id
      WHERE s.new_payer=$1 AND s.provider_agent_id=$2 AND anchor.deposit_evidence_hash IS NOT NULL
     LIMIT 1`,
    [payer.toLowerCase(), providerAgentId, [...POST_DEPOSIT_STATES]],
  );
  return eligible.rowCount === 1;
}

export async function eligibleProvidersForPayer(
  pool: Pick<Pool, "query">,
  payer: Hex,
  providerAgentId: string | null,
  limit: number,
): Promise<string[]> {
  const eligible = await pool.query<{ provider_agent_id: string }>(
    `SELECT DISTINCT provider_agent_id FROM (
       SELECT provider_agent_id FROM standard_orders
        WHERE lower(payer)=$1 AND state = ANY($4::text[]) AND deposit_evidence_hash IS NOT NULL
       UNION
       SELECT s.provider_agent_id FROM standard_provider_owner_swaps s
         JOIN standard_orders anchor ON anchor.order_id=s.order_id
        WHERE s.new_payer=$1 AND anchor.deposit_evidence_hash IS NOT NULL
     ) eligible
      WHERE ($2::text IS NULL OR provider_agent_id=$2)
      ORDER BY provider_agent_id LIMIT $3`,
    [payer.toLowerCase(), providerAgentId, limit, [...POST_DEPOSIT_STATES]],
  );
  return eligible.rows.map((row) => row.provider_agent_id);
}
