import { randomUUID } from "node:crypto";
import { DESIGN_CREATE_PATH, designPath, viewerPath } from "@oa/shared";
import { expect, test } from "./fixtures";

test("HTML artboard Code, canvas and inspector edit the same saved source", async ({
  page,
  member,
}) => {
  void member;
  const created = await page.request.post(DESIGN_CREATE_PATH, {
    headers: { "X-OA-Request": "1" },
    data: { title: "HTML editing", template: "blank", requestId: randomUUID() },
  });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const boardId = randomUUID();
  const source =
    '<!doctype html><html><head><style>body{font:16px system-ui;margin:0;padding:24px}</style></head><body><main data-oa-node="main"><h1 data-oa-node="title">Library</h1></main></body></html>';
  const added = await page.request.post(`${designPath(id)}/html`, {
    headers: { "X-OA-Request": "1" },
    data: {
      id,
      requestId: randomUUID(),
      baseVersion: 1,
      boardId,
      revision: null,
      value: { name: "Library", device: "desktop", source },
    },
  });
  expect(added.status()).toBe(200);

  await page.goto(viewerPath(id));
  await page.getByRole("button", { name: "HTML artboards" }).click();
  const canvas = page.getByTestId("html-design-canvas");
  await expect(canvas).toBeVisible();
  const frame = canvas.frameLocator('iframe[title="Library"]');
  await expect(frame.getByRole("heading", { name: "Library" })).toBeVisible();

  await canvas.getByRole("button", { name: "Code" }).click();
  await canvas
    .getByRole("textbox", { name: "HTML source" })
    .fill(source.replace("Library</h1>", "Saved Library</h1>"));
  await canvas.getByRole("button", { name: "Design", exact: true }).click();
  await expect(
    frame.getByRole("heading", { name: "Library", exact: true }),
  ).toBeVisible();
  await canvas.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    frame.getByRole("heading", { name: "Saved Library" }),
  ).toBeVisible();

  await frame.getByRole("heading", { name: "Saved Library" }).click();
  await expect(
    canvas.getByRole("complementary", { name: "HTML properties" }),
  ).toContainText("title");
  await canvas.getByRole("textbox", { name: "Text" }).fill("Visual Library");
  await canvas.getByRole("button", { name: "Apply text" }).click();
  await expect(
    frame.getByRole("heading", { name: "Visual Library" }),
  ).toBeVisible();
  await canvas.getByRole("button", { name: "Save", exact: true }).click();
  const inspected = await page.request.get(designPath(id));
  const snapshot = (await inspected.json()) as {
    htmlBoards: Record<string, { source: string }>;
  };
  expect(snapshot.htmlBoards[boardId].source).toContain("Visual Library</h1>");

  await canvas.getByRole("button", { name: "Code" }).click();
  await canvas
    .getByRole("textbox", { name: "HTML source" })
    .fill(
      snapshot.htmlBoards[boardId].source.replace(
        "Visual Library",
        "Unsaved Library",
      ),
    );
  page.once("dialog", (dialog) => void dialog.dismiss());
  await canvas.getByRole("button", { name: "Native" }).click();
  await expect(canvas).toBeVisible();
  await expect(
    canvas.getByRole("textbox", { name: "HTML source" }),
  ).toHaveValue(/Unsaved Library/);
});
