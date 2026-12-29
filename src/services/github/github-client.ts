/** Authenticated GitHub REST access. Failures become messages a user can act on. */

import { getIntegration } from "../integrations/tokenStore";
import { AppError } from "../../utils/errors";

export interface GitHubResponse {
  status: number;
  data: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export interface GitHub {
  /** Throws a readable AppError unless the status is successful or listed in `allow`. */
  request(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown, allow?: number[]): Promise<GitHubResponse>;
  hasScope(scope: string): boolean;
}

const RECONNECT = "Open Settings, Connected accounts, disconnect GitHub, then connect it again and approve the new access.";

export function githubErrorMessage(status: number, data: GitHubResponse["data"], rateLimited = false): string {
  const first = Array.isArray(data?.errors) ? data.errors.map((e: { message?: string; field?: string; code?: string }) => e?.message ?? [e?.field, e?.code].filter(Boolean).join(" ")).filter(Boolean).join("; ") : "";
  const detail = [data?.message, first].filter((part) => typeof part === "string" && part).join(" ").slice(0, 300);
  if (status === 401) return `GitHub no longer accepts this connection. ${RECONNECT}`;
  if (rateLimited) return "GitHub is limiting requests right now. Wait a few minutes and try again.";
  if (status === 403) return `GitHub refused this: ${detail || "no permission"}. If you should have access, reconnect. ${RECONNECT}`;
  if (status === 404) return "GitHub could not find that, or this account has no access to it.";
  if (status >= 500) return "GitHub is having problems right now. Check the repository before trying again.";
  return `GitHub refused this: ${detail || `error ${status}`}.`;
}

export async function githubFor(userId: string): Promise<GitHub> {
  const integration = await getIntegration(userId, "github");
  if (!integration || integration.status === "revoked") {
    throw new AppError("GitHub is not connected. Connect it from Settings, Connected accounts.", 400);
  }
  const scopes = new Set((integration.scopes ?? []).flatMap((scope) => scope.split(/[\s,]+/)).filter(Boolean));
  return {
    hasScope: (scope) => scopes.has(scope),
    async request(method, path, body, allow = []) {
      let response: Response;
      try {
        response = await fetch(`https://api.github.com${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${integration.accessToken}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(25_000),
        });
      } catch {
        throw new AppError(method === "GET" ? "GitHub could not be reached. Try again." : "GitHub did not answer. Check the repository before trying again.", 502);
      }
      const text = await response.text();
      let data: GitHubResponse["data"] = null;
      try { data = text ? JSON.parse(text) : null; } catch { /* Some endpoints answer without JSON. */ }
      if (!response.ok && !allow.includes(response.status)) {
        const limited = response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0");
        throw new AppError(githubErrorMessage(response.status, data, limited), response.status >= 500 ? 502 : 400);
      }
      return { status: response.status, data };
    },
  };
}
