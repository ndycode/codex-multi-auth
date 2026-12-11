import type { ApiRouteCredential } from "../api-route-store.js";
import { isRecord } from "../utils.js";

/** A credential/model policy only remaps affirmative Daybreak selections. */
export function applyModelDaybreakProgram(
 payload: Record<string, unknown>, credential: ApiRouteCredential, model: string,
): Record<string, unknown> {
 const target = credential.modelDaybreakPrograms?.[model];
 const programs = payload.access_programs;
 if (!target || !isRecord(programs) ||
  (programs.cyber !== "daybreak_blue" && programs.cyber !== "daybreak_red")) return payload;
 return { ...payload, access_programs: { ...programs, cyber: target } };
}
