import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { api } from "../api/client";

type HtmlBoard = {
  name: string;
  device: "desktop" | "mobile";
  source: string;
  revision: string;
  size?: { width: number; height: number };
  designSystem?: { artifactId: string; version: number };
};

type Layer = {
  id: string;
  label: string;
  depth: number;
  leaf: boolean;
  className: string;
};
const savedSchema = z.object({ version: z.number().int().positive() });
const escapeText = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/** The draft preview cannot execute script or fetch an arbitrary remote asset. */
const previewSource = (source: string) => {
  const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">`;
  return /<head\b[^>]*>/i.test(source)
    ? source.replace(/<head\b[^>]*>/i, (head) => `${head}${policy}`)
    : `${policy}${source}`;
};

function layersOf(source: string): Layer[] {
  const document = new DOMParser().parseFromString(source, "text/html");
  const nodes = [...document.querySelectorAll("[data-oa-node]")];
  const seen = new Set<string>();
  return nodes.flatMap((node) => {
    const id = node.getAttribute("data-oa-node") ?? "";
    if (!id || seen.has(id)) return [];
    seen.add(id);
    const label =
      (node.getAttribute("aria-label") || node.textContent || node.tagName)
        .trim()
        .replace(/\s+/g, " ")
        .slice(0, 38) || node.tagName.toLowerCase();
    let depth = 0;
    for (let parent = node.parentElement; parent; parent = parent.parentElement)
      if (parent.hasAttribute("data-oa-node")) depth++;
    return [
      {
        id,
        label: `${node.tagName.toLowerCase()} · ${label}`,
        depth,
        leaf: node.children.length === 0,
        className: node.getAttribute("class") ?? "",
      },
    ];
  });
}

/** Replace only the chosen leaf's text, retaining CSS and untouched markup. */
function replaceLeafText(
  source: string,
  id: string,
  value: string,
): string | null {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `(<([a-z][\\w-]*)\\b[^>]*\\bdata-oa-node=(?:"${escaped}"|'${escaped}')[^>]*>)([^<]*)(<\\/\\2\\s*>)`,
    "i",
  );
  if (!pattern.test(source)) return null;
  return source.replace(
    pattern,
    (_match, open: string, _tag: string, _old: string, close: string) =>
      `${open}${escapeText(value)}${close}`,
  );
}

/** Inline spacing is offered only when no class or authored selector can be overridden. */
function replaceSafeSpacing(
  source: string,
  id: string,
  property: "padding" | "gap",
  pixels: number,
): string | null {
  if (!Number.isInteger(pixels) || pixels < 0 || pixels > 256) return null;
  const document = new DOMParser().parseFromString(source, "text/html");
  const node = [...document.querySelectorAll("[data-oa-node]")].find(
    (candidate) => candidate.getAttribute("data-oa-node") === id,
  );
  if (!node || node.hasAttribute("class") || node.hasAttribute("id"))
    return null;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (
    new RegExp(
      `\\[\\s*data-oa-node\\s*=\\s*['"]?${escaped}['"]?\\s*\\]`,
      "i",
    ).test(source)
  )
    return null;
  const pattern = new RegExp(
    `(<[a-z][\\w-]*\\b[^>]*\\bdata-oa-node=(?:"${escaped}"|'${escaped}')[^>]*)(>)`,
    "i",
  );
  const match = source.match(pattern);
  if (!match) return null;
  const original = match[1];
  const style = original.match(/\bstyle=("([^"]*)"|'([^']*)')/i);
  const existing = style?.[2] ?? style?.[3] ?? "";
  if (style && (style[3] !== undefined || existing.includes('"'))) return null;
  if (new RegExp(`(?:^|;)\\s*${property}\\s*:`, "i").test(existing))
    return null;
  const next = style
    ? original.replace(
        style[0],
        `style="${existing.trim().replace(/;?$/, ";")} ${property}: ${pixels}px;"`,
      )
    : `${original} style="${property}: ${pixels}px;"`;
  return source.replace(original, next);
}

export function HtmlDesignCanvas({
  artifactId,
  version,
  boards,
  editable,
  nativeAvailable,
  onNative,
  onCommitted,
}: {
  artifactId: string;
  version: number;
  boards: Record<string, HtmlBoard>;
  editable: boolean;
  nativeAvailable: boolean;
  onNative: () => void;
  onCommitted: (version: number) => void;
}) {
  const ids = Object.keys(boards);
  const [boardId, setBoardId] = useState(() => {
    const linked = new URLSearchParams(window.location.search).get("htmlBoard");
    return linked && boards[linked] ? linked : (ids[0] ?? "");
  });
  const board = boards[boardId] ?? boards[ids[0]];
  const [draft, setDraft] = useState(board?.source ?? "");
  const [visualPreview, setVisualPreview] = useState<string>();
  const [mode, setMode] = useState<"design" | "code">("design");
  const [selected, setSelected] = useState<string>();
  const [text, setText] = useState("");
  const [spacing, setSpacing] = useState("");
  const [spacingKind, setSpacingKind] = useState<"padding" | "gap">("padding");
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [savedVersion, setSavedVersion] = useState<number>();
  const [present, setPresent] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const lastSource = useRef<{ id: string; source: string } | undefined>(
    undefined,
  );
  const queryClient = useQueryClient();
  const current = boards[boardId];
  const dirty = !!current && draft !== current.source;
  const codeDirty = dirty && visualPreview !== draft;
  const previewHtml = visualPreview ?? board?.source ?? "";
  const waitingForSource = savedVersion !== undefined && version < savedVersion;
  const layers = useMemo(() => layersOf(previewHtml), [previewHtml]);
  const picked = layers.find((layer) => layer.id === selected);

  useEffect(() => {
    if (!boards[boardId]) setBoardId(ids[0] ?? "");
  }, [boardId, boards, ids]);
  useEffect(() => {
    const prior = lastSource.current;
    const incoming = board?.source ?? "";
    setDraft((previous) => {
      if (
        prior?.id === boardId &&
        previous !== prior.source &&
        previous !== incoming &&
        incoming !== prior.source
      ) {
        setError(
          "This artboard changed elsewhere. Copy your draft before reloading the latest source.",
        );
        return previous;
      }
      return incoming;
    });
    lastSource.current = { id: boardId, source: incoming };
    setVisualPreview(undefined);
    setSelected(undefined);
  }, [board?.source, boardId]);
  useEffect(() => {
    const selectedNodes = new DOMParser()
      .parseFromString(previewHtml, "text/html")
      .querySelectorAll("[data-oa-node]");
    const node = selected
      ? [...selectedNodes].find(
          (item) => item.getAttribute("data-oa-node") === selected,
        )
      : undefined;
    setText(node?.textContent?.trim() ?? "");
  }, [selected, previewHtml]);
  useEffect(() => {
    const iframe = frame.current;
    if (!iframe || mode !== "design") return;
    const onLoad = () => {
      const doc = iframe.contentDocument;
      if (!doc) return;
      const onClick = (event: MouseEvent) => {
        const target = event.target as Node | null;
        if (target?.nodeType !== 1) return;
        const node = (target as Element).closest("[data-oa-node]");
        if (!node) return;
        event.preventDefault();
        setSelected(node.getAttribute("data-oa-node") ?? undefined);
      };
      doc.addEventListener("click", onClick);
      return () => doc.removeEventListener("click", onClick);
    };
    let cleanup: (() => void) | undefined;
    const loaded = () => {
      cleanup?.();
      cleanup = onLoad();
    };
    iframe.addEventListener("load", loaded);
    loaded();
    return () => {
      iframe.removeEventListener("load", loaded);
      cleanup?.();
    };
  }, [mode]);
  useEffect(() => {
    if (!present) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPresent(false);
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      if (dirty && !window.confirm("Discard unsaved HTML changes?")) return;
      const next = Math.max(
        0,
        Math.min(
          ids.length - 1,
          ids.indexOf(boardId) + (event.key === "ArrowRight" ? 1 : -1),
        ),
      );
      if (ids[next]) setBoardId(ids[next]);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [present, boardId, ids, dirty]);

  const chooseBoard = (id: string) => {
    if (dirty && !window.confirm("Discard unsaved HTML changes?")) return;
    setBoardId(id);
    const url = new URL(window.location.href);
    url.searchParams.set("htmlBoard", id);
    window.history.replaceState(window.history.state, "", url);
  };
  const leaveNative = () => {
    if (dirty && !window.confirm("Discard unsaved HTML changes?")) return;
    onNative();
  };
  const save = async () => {
    if (!board || !editable || !dirty || saving || waitingForSource) return;
    setSaving(true);
    setError(undefined);
    try {
      const result = await api.send(
        "POST",
        `/api/v1/artifacts/${artifactId}/design/html`,
        {
          id: artifactId,
          requestId: crypto.randomUUID(),
          baseVersion: version,
          boardId,
          revision: board.revision,
          value: {
            name: board.name,
            device: board.device,
            size: board.size,
            source: draft,
            designSystem: board.designSystem,
          },
        },
        savedSchema,
      );
      setSavedVersion(result.version);
      onCommitted(result.version);
      await queryClient.invalidateQueries({ queryKey: ["design", artifactId] });
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not save HTML board.",
      );
    } finally {
      setSaving(false);
    }
  };
  const createBoard = async () => {
    if (!editable || saving || waitingForSource) return;
    const name = window.prompt("Artboard name", "New HTML artboard")?.trim();
    if (!name) return;
    const id = crypto.randomUUID();
    const source = `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeText(name)}</title><style>body{margin:0;padding:32px;font:16px system-ui;color:#15181c;background:#fff}</style></head><body><main data-oa-node="${crypto.randomUUID()}"><h1 data-oa-node="${crypto.randomUUID()}">${escapeText(name)}</h1></main></body></html>`;
    setSaving(true);
    setError(undefined);
    try {
      const result = await api.send(
        "POST",
        `/api/v1/artifacts/${artifactId}/design/html`,
        {
          id: artifactId,
          requestId: crypto.randomUUID(),
          baseVersion: savedVersion ?? version,
          boardId: id,
          revision: null,
          value: { name, device: "desktop", source },
        },
        savedSchema,
      );
      setSavedVersion(result.version);
      onCommitted(result.version);
      setBoardId(id);
      await queryClient.invalidateQueries({ queryKey: ["design", artifactId] });
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not create HTML artboard.",
      );
    } finally {
      setSaving(false);
    }
  };
  if (!board)
    return (
      <div className="flex h-full flex-col bg-background text-foreground">
        <div className="flex items-center gap-2 border-b px-3 py-2">
          <strong className="text-sm">HTML artboards</strong>
          <button
            className="rounded border px-2 py-1 text-xs"
            type="button"
            onClick={leaveNative}
            disabled={!nativeAvailable}
          >
            Native
          </button>
        </div>
        {error && (
          <p role="alert" className="p-4 text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="m-auto max-w-sm text-center">
          <h2 className="text-lg font-semibold">Start with HTML</h2>
          <p className="my-3 text-sm text-muted-foreground">
            Create an artboard, then edit its source or select layers on the
            canvas.
          </p>
          <button
            className="rounded bg-primary px-4 py-2 text-sm text-primary-foreground disabled:opacity-50"
            type="button"
            disabled={!editable || saving || waitingForSource}
            onClick={() => void createBoard()}
          >
            {saving || waitingForSource ? "Updating…" : "New HTML artboard"}
          </button>
        </div>
      </div>
    );
  const size =
    board.size ??
    (board.device === "mobile"
      ? { width: 390, height: 532 }
      : { width: 768, height: 432 });
  const spacingSafe = !!picked && !picked.className;

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background text-foreground"
      data-testid="html-design-canvas"
    >
      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
        <strong className="mr-2 text-sm">HTML artboard</strong>
        {board.designSystem && (
          <span
            className="rounded border px-2 py-1 text-xs text-muted-foreground"
            title={`Pinned Design System ${board.designSystem.artifactId} v${board.designSystem.version}`}
          >
            Design System {board.designSystem.artifactId} · v
            {board.designSystem.version}
          </span>
        )}
        <button
          className="rounded border px-2 py-1 text-xs"
          type="button"
          onClick={leaveNative}
          disabled={!nativeAvailable}
        >
          Native
        </button>
        <button
          className="rounded border bg-accent px-2 py-1 text-xs"
          type="button"
        >
          HTML
        </button>
        <span className="mx-1 h-5 border-l" />
        <button
          className={
            mode === "design"
              ? "rounded bg-accent px-2 py-1 text-xs"
              : "rounded border px-2 py-1 text-xs"
          }
          type="button"
          onClick={() => setMode("design")}
        >
          Design
        </button>
        <button
          className={
            mode === "code"
              ? "rounded bg-accent px-2 py-1 text-xs"
              : "rounded border px-2 py-1 text-xs"
          }
          type="button"
          onClick={() => setMode("code")}
        >
          Code
        </button>
        <button
          className="rounded border px-2 py-1 text-xs"
          type="button"
          onClick={() => setPresent(true)}
        >
          Present
        </button>
        <div className="ml-auto flex items-center gap-2">
          {savedVersion && (
            <span className="text-xs text-muted-foreground">
              Saved v{savedVersion}
            </span>
          )}
          {dirty && <span className="text-xs text-amber-500">Unsaved</span>}
          {codeDirty && mode === "design" && (
            <span className="text-xs text-muted-foreground">
              Save to refresh preview
            </span>
          )}
          <button
            className="rounded bg-primary px-3 py-1 text-xs text-primary-foreground disabled:opacity-50"
            type="button"
            disabled={!dirty || !editable || saving || waitingForSource}
            onClick={() => void save()}
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
      {error && (
        <div
          className="border-b border-destructive px-3 py-2 text-sm text-destructive"
          role="alert"
        >
          {error}
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        <aside
          className="w-56 shrink-0 overflow-auto border-r p-3"
          aria-label="Artboards and layers"
        >
          <h2 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">
            Artboards
          </h2>
          {ids.map((id) => (
            <button
              className={`mb-1 block w-full rounded px-2 py-1 text-left text-sm ${id === boardId ? "bg-accent" : "hover:bg-accent"}`}
              key={id}
              type="button"
              onClick={() => chooseBoard(id)}
            >
              {boards[id].name}
            </button>
          ))}
          <button
            className="mt-2 rounded border px-2 py-1 text-xs disabled:opacity-50"
            type="button"
            disabled={
              !editable || saving || waitingForSource || ids.length >= 12
            }
            onClick={() => void createBoard()}
          >
            + Artboard
          </button>
          <h2 className="mb-2 mt-5 text-xs font-semibold uppercase text-muted-foreground">
            Layers
          </h2>
          {layers.length ? (
            layers.map((layer) => (
              <button
                className={`block w-full truncate rounded px-2 py-1 text-left text-xs ${selected === layer.id ? "bg-accent" : "hover:bg-accent"}`}
                key={layer.id}
                style={{ paddingLeft: 8 + layer.depth * 12 }}
                type="button"
                onClick={() => setSelected(layer.id)}
                title={layer.label}
              >
                {layer.label}
              </button>
            ))
          ) : (
            <p className="text-xs text-muted-foreground">
              Add data-oa-node IDs in Code to select layers.
            </p>
          )}
        </aside>
        <div className="min-w-0 flex-1 overflow-auto bg-muted/50 p-6">
          {mode === "code" ? (
            <textarea
              aria-label="HTML source"
              className="h-full min-h-[400px] w-full resize-none rounded border bg-background p-4 font-mono text-xs leading-5"
              spellCheck={false}
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value);
                setVisualPreview(undefined);
              }}
              readOnly={!editable}
            />
          ) : (
            <div
              className="mx-auto w-fit rounded border bg-white shadow-lg"
              style={{ width: size.width, height: size.height }}
            >
              {/* Same-origin access lets the editor select DOM nodes. Scripts, forms,
                popups and top navigation remain sandboxed. */}
              <iframe
                ref={frame}
                title={board.name}
                sandbox="allow-same-origin"
                srcDoc={previewSource(previewHtml)}
                className="h-full w-full border-0"
              />
            </div>
          )}
        </div>
        {mode === "design" && (
          <aside
            className="w-60 shrink-0 overflow-auto border-l p-3"
            aria-label="HTML properties"
          >
            <h2 className="mb-3 text-xs font-semibold uppercase text-muted-foreground">
              Inspector
            </h2>
            {picked ? (
              <>
                <p className="mb-2 break-all font-mono text-xs text-muted-foreground">
                  {picked.id}
                </p>
                <label className="mb-2 block text-xs">
                  Text
                  <input
                    className="mt-1 w-full rounded border bg-background px-2 py-1 text-sm"
                    value={text}
                    disabled={!picked.leaf || !editable || codeDirty}
                    onChange={(event) => setText(event.target.value)}
                  />
                </label>
                <button
                  className="mb-4 rounded border px-2 py-1 text-xs disabled:opacity-50"
                  type="button"
                  disabled={!picked.leaf || !editable || codeDirty}
                  onClick={() => {
                    const next = replaceLeafText(draft, picked.id, text);
                    if (next) {
                      setDraft(next);
                      setVisualPreview(next);
                    } else
                      setError(
                        "Select a text-only element or edit its markup in Code.",
                      );
                  }}
                >
                  Apply text
                </button>
                <label className="mb-2 block text-xs">
                  Spacing
                  <select
                    className="mt-1 w-full rounded border bg-background px-2 py-1 text-sm"
                    value={spacingKind}
                    onChange={(event) =>
                      setSpacingKind(event.target.value as "padding" | "gap")
                    }
                  >
                    <option value="padding">Padding</option>
                    <option value="gap">Gap</option>
                  </select>
                </label>
                <input
                  className="w-full rounded border bg-background px-2 py-1 text-sm"
                  type="number"
                  min="0"
                  max="256"
                  value={spacing}
                  onChange={(event) => setSpacing(event.target.value)}
                  aria-label="Spacing pixels"
                  disabled={!spacingSafe || !editable || codeDirty}
                />
                <button
                  className="mt-2 rounded border px-2 py-1 text-xs disabled:opacity-50"
                  type="button"
                  disabled={!spacingSafe || !editable || codeDirty}
                  onClick={() => {
                    const next = replaceSafeSpacing(
                      draft,
                      picked.id,
                      spacingKind,
                      Number(spacing),
                    );
                    if (next) {
                      setDraft(next);
                      setVisualPreview(next);
                    } else
                      setError(
                        "This spacing comes from CSS. Edit its rule in Code to preserve responsive styles.",
                      );
                  }}
                >
                  Apply spacing
                </button>
                {!spacingSafe && (
                  <p className="mt-2 text-xs text-muted-foreground">
                    Class-driven styles stay in CSS. Use Code to edit the
                    original rule.
                  </p>
                )}
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                Select a layer on the canvas or in the layer list.
              </p>
            )}
          </aside>
        )}
      </div>
      {present && (
        <div
          className="fixed inset-0 z-50 flex flex-col bg-black/95 p-5 text-white"
          role="dialog"
          aria-modal="true"
          aria-label="Present artboards"
        >
          <div className="mb-3 flex items-center justify-between text-sm">
            <span>{board.name} · Arrow keys to navigate</span>
            <button
              className="rounded border px-3 py-1"
              onClick={() => setPresent(false)}
              type="button"
            >
              Close
            </button>
          </div>
          <iframe
            title={`${board.name} presentation`}
            sandbox="allow-same-origin"
            srcDoc={previewSource(previewHtml)}
            className="mx-auto min-h-0 flex-1 border-0 bg-white"
            style={{ width: size.width, maxWidth: "100%" }}
          />
        </div>
      )}
    </div>
  );
}
