import { env } from "cloudflare:workers";
import {
  DESIGN_CREATE_PATH,
  DesignSnapshotSchema,
  designAppearanceField,
  designBoardPath,
  designElementField,
  designPath,
  R,
  UploadCreatedSchema,
} from "@oa/shared";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { api, errOf, login } from "./helpers.js";

const app = createApp();
const uuid = () => crypto.randomUUID();
const source =
  '<!doctype html><html><head><meta charset="utf-8"><style>.card{display:grid;gap:12px}</style></head><body><main class="card" data-oa-node="library"><h1 data-oa-node="title">Library</h1></main></body></html>';

it("saves an HTML artboard in a Design and preserves its exact source across versions", async () => {
  const { cookie } = await login(`html-design-${uuid()}@x.com`);
  const created = await api(app, DESIGN_CREATE_PATH, cookie, {
    method: "POST",
    body: { title: "HTML canvas", template: "blank", requestId: uuid() },
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const { id } = await created.json<{ id: string }>();
  const boardId = uuid();
  const value = { name: "Library", device: "desktop", source };
  const requestId = uuid();
  const post = (body: unknown) =>
    api(app, `${designPath(id)}/html`, cookie, { method: "POST", body });
  const first = await post({
    id,
    requestId,
    baseVersion: 1,
    boardId,
    revision: null,
    value,
  });
  expect(first.status, await first.clone().text()).toBe(200);
  const saved = DesignSnapshotSchema.parse(
    await (await api(app, designPath(id), cookie)).json(),
  );
  expect(saved.version).toBe(2);
  expect(saved.htmlBoards?.[boardId]?.source).toBe(source);
  expect(saved.htmlBoards?.[boardId]?.revision).toBeTruthy();
  const html = await (
    await api(app, R.versionFile(id, 2, designBoardPath(boardId)), cookie)
  ).text();
  expect(html).toContain('sandbox=""');
  expect(html).toContain("data-oa-node=&quot;title&quot;");
  const retried = await post({
    id,
    requestId,
    baseVersion: 1,
    boardId,
    revision: null,
    value,
  });
  expect(retried.status).toBe(200);
  expect((await retried.json<{ version: number }>()).version).toBe(2);
  const stale = await post({
    id,
    requestId: uuid(),
    baseVersion: 1,
    boardId,
    revision: null,
    value: { ...value, name: "Changed" },
  });
  expect(stale.status).toBe(409);
  expect((await errOf(stale)).details).toMatchObject({ current: { source } });
  expect((await api(app, `${designPath(id)}?version=1`, cookie)).status).toBe(
    200,
  );
});

it("rejects executable HTML and arbitrary resource loading atomically", async () => {
  const { cookie } = await login(`html-design-safe-${uuid()}@x.com`);
  const created = await api(app, DESIGN_CREATE_PATH, cookie, {
    method: "POST",
    body: { title: "Safe canvas", template: "blank", requestId: uuid() },
  });
  const { id } = await created.json<{ id: string }>();
  for (const dangerous of [
    "<script>alert(1)</script>",
    '<div onclick="alert(1)">Click</div>',
    "<style>@import url(https://example.com/x.css)</style>",
    '<img src="https://example.com/x.png">',
    '<iframe src="https://example.com"></iframe>',
  ]) {
    const response = await api(app, `${designPath(id)}/html`, cookie, {
      method: "POST",
      body: {
        id,
        requestId: uuid(),
        baseVersion: 1,
        boardId: uuid(),
        revision: null,
        value: { name: "Unsafe", device: "desktop", source: dangerous },
      },
    });
    expect(response.status, dangerous).toBe(400);
  }
  const snapshot = DesignSnapshotSchema.parse(
    await (await api(app, designPath(id), cookie)).json(),
  );
  expect(snapshot.version).toBe(1);
  expect(snapshot.htmlBoards).toBeUndefined();
});

it("merges edits to separate HTML boards while preserving native Design fields", async () => {
  const { cookie } = await login(`html-design-merge-${uuid()}@x.com`);
  const created = await api(app, DESIGN_CREATE_PATH, cookie, {
    method: "POST",
    body: { title: "Independent boards", template: "blank", requestId: uuid() },
  });
  const { id } = await created.json<{ id: string }>();
  const firstId = uuid();
  const secondId = uuid();
  const apply = (body: unknown) =>
    api(app, `${designPath(id)}/html`, cookie, { method: "POST", body });
  const value = (name: string) => ({ name, device: "desktop", source });
  expect(
    (
      await apply({
        id,
        requestId: uuid(),
        baseVersion: 1,
        boardId: firstId,
        revision: null,
        value: value("First"),
      })
    ).status,
  ).toBe(200);
  const firstRevision = DesignSnapshotSchema.parse(
    await (await api(app, designPath(id), cookie)).json(),
  ).htmlBoards?.[firstId]?.revision;
  expect(firstRevision).toBeTruthy();
  expect(
    (
      await apply({
        id,
        requestId: uuid(),
        baseVersion: 1,
        boardId: secondId,
        revision: null,
        value: value("Second"),
      })
    ).status,
  ).toBe(200);
  const beforeNative = DesignSnapshotSchema.parse(
    await (await api(app, designPath(id), cookie)).json(),
  );
  const native = await api(app, designPath(id), cookie, {
    method: "POST",
    body: {
      requestId: uuid(),
      baseVersion: beforeNative.version,
      changes: [
        {
          field: "token.spacing",
          revision: beforeNative.fields["token.spacing"].revision,
          value: 28,
        },
      ],
    },
  });
  expect(native.status, await native.clone().text()).toBe(200);
  const updated = await apply({
    id,
    requestId: uuid(),
    baseVersion: 2,
    boardId: firstId,
    revision: firstRevision,
    value: value("Renamed first"),
  });
  expect(updated.status, await updated.clone().text()).toBe(200);
  const current = DesignSnapshotSchema.parse(
    await (await api(app, designPath(id), cookie)).json(),
  );
  expect(current.version).toBe(5);
  expect(current.htmlBoards?.[firstId]?.name).toBe("Renamed first");
  expect(current.htmlBoards?.[secondId]?.name).toBe("Second");
  expect(current.fields["token.spacing"].value).toBe(28);
});

it("retains native image bytes when an HTML board is added", async () => {
  const { cookie } = await login(`html-design-asset-${uuid()}@x.com`);
  const created = await api(app, DESIGN_CREATE_PATH, cookie, {
    method: "POST",
    body: { title: "Mixed Design", template: "blank", requestId: uuid() },
  });
  const { id } = await created.json<{ id: string }>();
  const png = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQDrjwHwAEIAJDihRn9wAAAABJRU5ErkJggg==",
    ),
    (char) => char.charCodeAt(0),
  );
  const hash = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", png)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  const asset = `design/assets/${hash}.png`;
  const uploadResponse = await api(app, R.uploads, cookie, {
    method: "POST",
    body: { artifactId: id, path: asset, size: png.length, sha256: hash },
  });
  const upload = UploadCreatedSchema.parse(await uploadResponse.json());
  const put = await app.fetch(
    new Request(upload.url, {
      method: "PUT",
      body: png,
      headers: { "content-length": String(png.length) },
    }),
    env,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  expect(put.status).toBe(204);
  const before = DesignSnapshotSchema.parse(
    await (await api(app, designPath(id), cookie)).json(),
  );
  const elementId = uuid();
  const native = await api(app, designPath(id), cookie, {
    method: "POST",
    body: {
      requestId: uuid(),
      baseVersion: before.version,
      uploads: { [asset]: upload.uploadId },
      changes: [
        {
          field: "layout",
          revision: before.native?.layout.revision,
          value: [
            {
              id: uuid(),
              name: "Page",
              boards: [
                {
                  id: uuid(),
                  name: "Image",
                  device: "desktop",
                  elements: [{ id: elementId, kind: "image" }],
                },
              ],
            },
          ],
        },
        {
          field: designElementField(elementId),
          revision: null,
          value: "Picture",
        },
        {
          field: designAppearanceField(elementId),
          revision: null,
          value: { image: asset },
        },
      ],
    },
  });
  expect(native.status, await native.clone().text()).toBe(200);
  const saved = await api(app, `${designPath(id)}/html`, cookie, {
    method: "POST",
    body: {
      id,
      requestId: uuid(),
      baseVersion: 2,
      boardId: uuid(),
      revision: null,
      value: { name: "Markup", device: "desktop", source },
    },
  });
  expect(saved.status, await saved.clone().text()).toBe(200);
  const file = await api(app, R.versionFile(id, 3, asset), cookie);
  expect(file.status).toBe(200);
  expect(new Uint8Array(await file.arrayBuffer())).toEqual(png);
});

it("pins an accessible Design System version without changing older boards", async () => {
  const { cookie } = await login(`html-design-system-${uuid()}@x.com`);
  const kitManifest = JSON.stringify({
    schemaVersion: 1,
    kind: "design-system",
    tokens: "tokens.css",
    boardTokens: "board-tokens.css",
    components: [],
  });
  const kitResponse = await api(app, R.artifacts, cookie, {
    method: "POST",
    body: {
      title: "UI kit",
      entry: "index.html",
      files: {
        "index.html": "<h1>Kit</h1>",
        "design-system.json": kitManifest,
        "tokens.css": ":root{--oa-bg:white}",
        "board-tokens.css": ":root{--oa-bg:white}",
      },
    },
  });
  expect(kitResponse.status, await kitResponse.clone().text()).toBe(201);
  const kit = await kitResponse.json<{ id: string; version: number }>();
  const created = await api(app, DESIGN_CREATE_PATH, cookie, {
    method: "POST",
    body: { title: "Pinned Design", template: "blank", requestId: uuid() },
  });
  const { id } = await created.json<{ id: string }>();
  const boardId = uuid();
  const pinned = await api(app, `${designPath(id)}/html`, cookie, {
    method: "POST",
    body: {
      id,
      requestId: uuid(),
      baseVersion: 1,
      boardId,
      revision: null,
      value: {
        name: "Pinned",
        device: "desktop",
        source,
        designSystem: { artifactId: kit.id, version: kit.version },
      },
    },
  });
  expect(pinned.status, await pinned.clone().text()).toBe(200);
  const updatedKit = await api(app, R.versions(kit.id), cookie, {
    method: "POST",
    body: {
      entry: "index.html",
      expectedVersion: kit.version,
      files: {
        "index.html": "<h1>Kit v2</h1>",
        "design-system.json": kitManifest,
      },
    },
  });
  expect(updatedKit.status, await updatedKit.clone().text()).toBe(201);
  const design = DesignSnapshotSchema.parse(
    await (await api(app, designPath(id), cookie)).json(),
  );
  expect(design.htmlBoards?.[boardId]?.designSystem).toEqual({
    artifactId: kit.id,
    version: 1,
  });
  expect(design.htmlBoards?.[boardId]?.source).toBe(source);
});

it("rejects an old HTML write after a full Design restore", async () => {
  const { cookie } = await login(`html-design-restore-${uuid()}@x.com`);
  const created = await api(app, DESIGN_CREATE_PATH, cookie, {
    method: "POST",
    body: { title: "Restore boundary", template: "blank", requestId: uuid() },
  });
  const { id } = await created.json<{ id: string }>();
  const first = await api(app, `${designPath(id)}/html`, cookie, {
    method: "POST",
    body: {
      id,
      requestId: uuid(),
      baseVersion: 1,
      boardId: uuid(),
      revision: null,
      value: { name: "First", device: "desktop", source },
    },
  });
  expect(first.status).toBe(200);
  const restored = await api(app, R.restoreVersion(id, 1), cookie, {
    method: "POST",
    body: {},
  });
  expect(restored.status, await restored.clone().text()).toBe(201);
  const oldCommand = await api(app, `${designPath(id)}/html`, cookie, {
    method: "POST",
    body: {
      id,
      requestId: uuid(),
      baseVersion: 1,
      boardId: uuid(),
      revision: null,
      value: { name: "Stale", device: "desktop", source },
    },
  });
  expect(oldCommand.status).toBe(409);
  expect((await errOf(oldCommand)).code).toBe("version_conflict");
});
