import { principalFrom, jsonError } from "./server";
import type { Principal } from "@infra/auth";

/** Require an authenticated principal, or return a 401 Response. */
export function requirePrincipal(request: Request): { principal: Principal } | { response: Response } {
  const principal = principalFrom(request);
  if (!principal) {
    return { response: jsonError(401, { error: "UNAUTHENTICATED" }) };
  }
  return { principal };
}

export function requireRole(
  request: Request,
  roles: Principal["role"][],
): { principal: Principal } | { response: Response } {
  const auth = requirePrincipal(request);
  if ("response" in auth) return auth;
  if (!roles.includes(auth.principal.role)) {
    return { response: jsonError(403, { error: "FORBIDDEN" }) };
  }
  return auth;
}
