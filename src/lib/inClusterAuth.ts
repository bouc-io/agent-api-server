import { tokenManager } from "./tokenManager";
import { createComponentLogger } from "./logger";

const log = createComponentLogger("in-cluster-auth");

/**
 * The cluster-local DNS suffix. A token (the service token here, a user's token
 * in memory-distiller) is only ever sent to a host whose name ends with it.
 *
 * Phase 11: a provider row of type `boucio` / `ollama` names its own
 * `api_endpoint`, and an `org_admin_enterprise` may create provider rows. Before
 * this rule, a row pointing at an external host would have received agent-api's
 * service token, which is the fallback identity it uses toward memory-api, so it
 * acts across users. The rule is enforced on the host, not on trust in the row.
 * A short in-cluster form (`ollama-chart.default`) still works as an endpoint;
 * it just gets no token, which is why every configured endpoint uses the full
 * form.
 */
export const IN_CLUSTER_SUFFIX = ".svc.cluster.local";

export function isInClusterUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
    return host.endsWith(IN_CLUSTER_SUFFIX);
  } catch {
    return false;
  }
}

/**
 * The cluster service token for a request to `url`, or null when `url` is not
 * in-cluster. A withheld token is logged (`llm_auth_withheld`, host only) so it
 * can be seen without capturing traffic.
 */
export async function clusterTokenFor(url: string): Promise<string | null> {
  if (!isInClusterUrl(url)) {
    let host = "(unparseable)";
    try {
      host = new URL(url).host;
    } catch {
      // keep the placeholder
    }
    log.info(
      { event: "llm_auth_withheld", host, token: "service" },
      "llm_auth_withheld: endpoint is outside the cluster, no token sent",
    );
    return null;
  }
  return (await tokenManager.getAccessToken()) ?? null;
}
