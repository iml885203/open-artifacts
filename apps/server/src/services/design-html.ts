import {
  DESIGN_SOURCE,
  type DesignHtmlApplySchema,
  DesignSourceSchema,
  type Member,
  viewerPath,
} from "@oa/shared";
import type { z } from "zod";
import { authorize, callerOf } from "../auth/authz.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { type AgentAttr, viaKey } from "./agent-usage.js";
import { publish, readVersionFile } from "./artifacts.js";
import { authoredPlan, inspectDesign } from "./design.js";
import { validateDesignHtmlSource } from "./design-html-source.js";

type Ctx = Pick<ExecutionContext, "waitUntil">;
type Input = z.infer<typeof DesignHtmlApplySchema>;

async function digest(value: string) {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Save exactly one HTML artboard while preserving independent native edits. */
export async function commitHtmlDesign(
  env: Env,
  user: Member,
  input: Input,
  agent: AgentAttr | null,
  ctx?: Ctx,
) {
  const { id, requestId, baseVersion, boardId, revision, value } = input;
  const caller = callerOf(user);
  await authorize(env, caller, id, "publish");
  if (value) validateDesignHtmlSource(value.source);
  if (value?.designSystem) {
    const { artifactId, version } = value.designSystem;
    const { body } = await readVersionFile(
      env,
      caller,
      artifactId,
      version,
      "design-system.json",
    );
    if (body.size > 256 * 1024)
      throw new ApiError(
        "bad_request",
        "The Design System manifest is too large.",
      );
    let manifest: unknown;
    try {
      manifest = await body.json();
    } catch {
      throw new ApiError(
        "bad_request",
        "The Design System manifest is invalid.",
      );
    }
    if (
      !manifest ||
      typeof manifest !== "object" ||
      !("kind" in manifest) ||
      manifest.kind !== "design-system" ||
      !("schemaVersion" in manifest) ||
      manifest.schemaVersion !== 1 ||
      !("tokens" in manifest) ||
      manifest.tokens !== "tokens.css" ||
      !("boardTokens" in manifest) ||
      manifest.boardTokens !== "board-tokens.css" ||
      !("components" in manifest) ||
      !Array.isArray(manifest.components)
    )
      throw new ApiError(
        "bad_request",
        "The pinned artifact is not a Design System.",
      );
  }
  const actor = await digest(
    JSON.stringify([user.id, agent?.via ? viaKey(agent.via) : null]),
  );
  const fingerprint = await digest(
    JSON.stringify(["html-board", baseVersion, boardId, revision, value]),
  );
  const result = (version: number) => ({
    id,
    version,
    format: "design" as const,
    url: appOrigin(env) + viewerPath(id, version),
  });
  const replay = async () => {
    const receipt = await env.DB.prepare(
      "select version, fingerprint from design_requests where artifact_id = ? and actor = ? and request_id = ?",
    )
      .bind(id, actor, requestId)
      .first<{ version: number; fingerprint: string }>();
    if (!receipt) return null;
    if (receipt.fingerprint !== fingerprint)
      throw new ApiError(
        "conflict",
        "This requestId belongs to a different Design command.",
      );
    return result(receipt.version);
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    await authorize(env, caller, id, "publish");
    const duplicate = await replay();
    if (duplicate) return duplicate;
    const current = await inspectDesign(env, caller, id);
    if (baseVersion > current.version)
      throw new ApiError(
        "version_conflict",
        "The Design base version is newer than the current version.",
        { currentVersion: current.version },
      );
    const base =
      baseVersion === current.version
        ? current
        : await inspectDesign(env, caller, id, baseVersion);
    const restored =
      baseVersion < current.version &&
      (await env.DB.prepare(
        `select 1 from versions v where v.artifact_id = ?
         and v.version > ? and v.version <= ?
         and not exists (select 1 from design_requests r where r.artifact_id = v.artifact_id and r.version = v.version)
         limit 1`,
      )
        .bind(id, baseVersion, current.version)
        .first());
    const old = current.htmlBoards?.[boardId];
    const baseRevision = base.htmlBoards?.[boardId]?.revision ?? null;
    if (
      restored ||
      baseRevision !== revision ||
      (old?.revision ?? null) !== revision
    )
      throw new ApiError(
        "version_conflict",
        "The HTML artboard changed. Inspect the current source before retrying.",
        {
          currentVersion: current.version,
          boardId,
          current: old ?? null,
        },
      );
    const htmlBoards = { ...current.htmlBoards };
    if (value) {
      if (
        !old &&
        current.native?.layout.value.some(({ boards }) =>
          boards.some(({ id: nativeId }) => nativeId === boardId),
        )
      )
        throw new ApiError(
          "bad_request",
          "The artboard ID is already used by a native artboard.",
        );
      htmlBoards[boardId] = { ...value, revision: crypto.randomUUID() };
    } else {
      if (!old)
        throw new ApiError("bad_request", "The HTML artboard does not exist.");
      delete htmlBoards[boardId];
    }
    const nativeCount =
      current.native?.layout.value.reduce(
        (count, page) => count + page.boards.length,
        0,
      ) ?? 0;
    if (nativeCount + Object.keys(htmlBoards).length > 12)
      throw new ApiError(
        "bad_request",
        "Use up to 12 Design artboards in total.",
      );
    const next = DesignSourceSchema.parse({
      renderer: current.renderer,
      fields: current.fields,
      native: current.native,
      htmlBoards,
    });
    try {
      const saved = await publish(
        env,
        user,
        {
          id,
          entry: DESIGN_SOURCE,
          format: "design",
          expectedVersion: current.version,
          message: value
            ? `Updated HTML artboard ${value.name}`
            : "Removed HTML artboard",
        },
        agent,
        ctx,
        "version",
        {
          design: {
            plan: await authoredPlan(env, id, next, current),
            receipt: { actor, requestId, fingerprint, inverse: "[]" },
          },
        },
      );
      return result(saved.version);
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== "version_conflict") {
        const duplicate = await replay();
        if (duplicate) return duplicate;
        throw error;
      }
    }
  }
  const duplicate = await replay();
  if (duplicate) return duplicate;
  throw new ApiError(
    "version_conflict",
    "The Design changed during this update. Inspect and retry.",
  );
}
