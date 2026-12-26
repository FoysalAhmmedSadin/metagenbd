// Filename-matching unit tests (run: bun test client/src/lib.filename.test.ts).
// Stock sites attach metadata by matching the CSV Filename to the uploaded
// asset's filename, so the export name must be the exact original basename
// with only the extension set by the Format selector.
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SETTINGS, PLATFORMS, buildCsv, buildTxt,
  duplicateExportNames, exportFileName, type ExportItem, type Settings,
} from "./lib";

describe("exportFileName preserves the exact basename", () => {
  test("spaces and underscores, EPS/AI/None", () => {
    expect(exportFileName("Halloween Stickers_01.jpg", "eps")).toBe("Halloween Stickers_01.eps");
    expect(exportFileName("Halloween Stickers_01.jpg", "ai")).toBe("Halloween Stickers_01.ai");
    expect(exportFileName("Halloween Stickers_01.jpg", "none")).toBe("Halloween Stickers_01.jpg");
  });
  test("case, hyphens, numbers and spaces are never normalized", () => {
    expect(exportFileName("My-File_Name 2026 FINAL.PNG", "eps")).toBe("My-File_Name 2026 FINAL.eps");
    expect(exportFileName("UPPERCASE.JPG", "ai")).toBe("UPPERCASE.ai");
    expect(exportFileName("  leading and trailing .jpg", "eps")).toBe("  leading and trailing .eps");
    expect(exportFileName("cat (1) [v2].jpg", "eps")).toBe("cat (1) [v2].eps");
    expect(exportFileName("My, File_01.jpg", "eps")).toBe("My, File_01.eps");
  });
  test("only the last extension is replaced (multiple dots)", () => {
    expect(exportFileName("My.File.v2.JPG", "eps")).toBe("My.File.v2.eps");
    expect(exportFileName("archive.tar.gz", "ai")).toBe("archive.tar.ai");
    expect(exportFileName("a.b.c.d.png", "none")).toBe("a.b.c.d.png");
  });
  test("edge cases", () => {
    expect(exportFileName("noextension", "eps")).toBe("noextension.eps");
    expect(exportFileName(".hidden", "eps")).toBe(".hidden.eps");
    expect(exportFileName("file.", "eps")).toBe("file.eps");
    expect(exportFileName("already.eps", "eps")).toBe("already.eps");
    expect(exportFileName("vector.AI", "eps")).toBe("vector.eps");
    expect(exportFileName("photo.jpeg", "ai")).toBe("photo.ai");
  });
});

describe("duplicateExportNames", () => {
  test("clashes created by the Format selector", () => {
    expect(duplicateExportNames(["cat.jpg", "cat.png"], "eps")).toEqual(["cat.eps"]);
    expect(duplicateExportNames(["cat.jpg", "cat.png"], "none")).toEqual([]);
    expect(duplicateExportNames(["cat.jpg", "cat.eps"], "eps")).toEqual(["cat.eps"]);
    expect(duplicateExportNames(["cat.jpg", "cat.eps"], "none")).toEqual([]);
  });
  test("same name twice and case-insensitive clashes", () => {
    expect(duplicateExportNames(["cat.jpg", "cat.jpg"], "none")).toEqual(["cat.jpg"]);
    expect(duplicateExportNames(["Cat.jpg", "cat.png"], "eps")).toEqual(["Cat.eps"]);
  });
  test("no duplicates / multiple groups / empty", () => {
    expect(duplicateExportNames(["a.jpg", "b.jpg", "c.jpg"], "eps")).toEqual([]);
    expect(duplicateExportNames(["a.jpg", "a.png", "b.jpg", "b.webp", "c.jpg"], "ai"))
      .toEqual(["a.ai", "b.ai"]);
    expect(duplicateExportNames([], "eps")).toEqual([]);
  });
});

const item: ExportItem = {
  fileName: "Halloween Stickers_01.jpg", title: "Cute Halloween Stickers Set",
  description: "A set of cute Halloween stickers.", keywords: "halloween, sticker, pumpkin",
  category: "Graphic Resources", prompt: "cute halloween stickers", negativePrompt: "",
};

describe("platform CSV/TXT rows carry the exact filename", () => {
  test("all 8 platforms, None/EPS/AI", () => {
    for (const p of PLATFORMS) {
      for (const fmt of ["none", "eps", "ai"] as const) {
        const s: Settings = { ...DEFAULT_SETTINGS, mode: "metadata", platform: p.id, exportFormat: fmt };
        const csv = buildCsv([item], s);
        const expected = fmt === "none" ? "Halloween Stickers_01.jpg" : `Halloween Stickers_01.${fmt}`;
        expect(csv).toContain(expected);
        expect(csv.split("\r\n")[0]).toContain("Filename");
      }
    }
  });
  test("TXT and prompt mode", () => {
    const sEps: Settings = { ...DEFAULT_SETTINGS, exportFormat: "eps" };
    expect(buildTxt([item], sEps).startsWith("File: Halloween Stickers_01.eps")).toBe(true);
    const sPrompt: Settings = { ...DEFAULT_SETTINGS, mode: "prompt", exportFormat: "ai" };
    expect(buildCsv([item], sPrompt)).toContain("Halloween Stickers_01.ai");
    expect(buildTxt([item], sPrompt).startsWith("File: Halloween Stickers_01.ai")).toBe(true);
  });
  test("comma in basename stays intact (CSV-quoted, not renamed)", () => {
    const sEps: Settings = { ...DEFAULT_SETTINGS, exportFormat: "eps" };
    expect(buildCsv([{ ...item, fileName: "My, File_01.jpg" }], sEps)).toContain('"My, File_01.eps"');
  });
});
