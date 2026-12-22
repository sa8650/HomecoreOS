import type { WorkerBindings } from "../config/env";
import type { CustomFetch, DbClient } from "./db";
import { EmqxClient, isEmqxConfigured } from "./emqx";

export type PurgeOutcome =
  | {
      ok: true;
      accountId: string;
      deletedUsers: string[];
      preservedUsers: string[];
      /** Broker identities revoked on EMQX (0 when the broker is not configured). */
      revokedBrokerIdentities: number;
    }
  | {
      ok: false;
      status: 404 | 500 | 502;
      error: string;
      code: string;
    };

/**
 * The one account-purge mechanism, shared by customer account deletion
 * (`POST /api/account/request-deletion`) and Platform Admin deletion
 * (`DELETE /api/admin/accounts/:id`).
 *
 * Order matters:
 *   1. Revoke every active broker identity first (controller MQTT
 *      credentials and browser realtime credentials). If EMQX is configured
 *      and any revocation fails, the purge is aborted — a "successful"
 *      deletion with live credentials would leave a banned tenant's devices
 *      talking to the broker.
 *   2. Call the `purge_customer_account` RPC, which hard-deletes the
 *      account, everything it owns, and (when the user has no remaining
 *      membership) the customer identity itself — all in one transaction.
 *
 * Global data (Board Library, firmware releases, project templates) is
 * never touched: the RPC only walks account-owned rows and the user's own
 * identity.
 */
export async function purgeAccountCompletely(params: {
  db: DbClient;
  env: WorkerBindings;
  emqxFetch?: CustomFetch;
  accountId: string;
}): Promise<PurgeOutcome> {
  const { db, env, emqxFetch, accountId } = params;

  const { data: account } = await db
    .from("accounts")
    .select("id")
    .eq("id", accountId)
    .maybeSingle();
  if (!account) {
    return {
      ok: false,
      status: 404,
      error: "Account not found.",
      code: "ACCOUNT_NOT_FOUND",
    };
  }

  // ---- 1. Revoke external credentials before any row disappears. ----
  const [{ data: mqttCreds }, { data: realtimeCreds }] = await Promise.all([
    db
      .from("mqtt_credentials_metadata")
      .select("mqtt_username,mqtt_client_id")
      .eq("account_id", accountId)
      .eq("status", "active"),
    db
      .from("realtime_web_sessions")
      .select("mqtt_username")
      .eq("account_id", accountId)
      .is("revoked_at", null),
  ]);

  const controllerIdentities = (mqttCreds ?? []) as Array<{
    mqtt_username: string;
    mqtt_client_id: string;
  }>;
  const realtimeIdentities = (realtimeCreds ?? []) as Array<{
    mqtt_username: string;
  }>;

  let revoked = 0;
  if (isEmqxConfigured(env)) {
    const emqx = new EmqxClient(env, emqxFetch);
    const failures: string[] = [];

    for (const cred of controllerIdentities) {
      try {
        await emqx.revokeControllerCredentials(
          cred.mqtt_username,
          cred.mqtt_client_id
        );
        revoked += 1;
      } catch {
        failures.push(cred.mqtt_username);
      }
    }
    for (const cred of realtimeIdentities) {
      try {
        await emqx.revokeMqttIdentity(cred.mqtt_username, cred.mqtt_username);
        revoked += 1;
      } catch {
        failures.push(cred.mqtt_username);
      }
    }

    if (failures.length > 0) {
      return {
        ok: false,
        status: 502,
        error:
          "Some broker credentials could not be revoked, so nothing was deleted. Try again.",
        code: "BROKER_REVOKE_FAILED",
      };
    }
  }

  // ---- 2. Transactional purge. ----
  const { data, error } = await db.rpc("purge_customer_account", {
    p_account_id: accountId,
  });
  if (error || !data) {
    console.error(
      `purge_customer_account failed for ${accountId}: ${error?.message ?? "no result"}`
    );
    return {
      ok: false,
      status: 500,
      error: "The account could not be deleted. Please try again.",
      code: "PURGE_FAILED",
    };
  }

  const rows = Array.isArray(data) ? data : [data];
  const row = rows[0] as
    | { result?: { deleted_users?: string[]; preserved_users?: string[] } }
    | undefined;
  const result = row?.result;

  return {
    ok: true,
    accountId,
    deletedUsers: result?.deleted_users ?? [],
    preservedUsers: result?.preserved_users ?? [],
    revokedBrokerIdentities: revoked,
  };
}
