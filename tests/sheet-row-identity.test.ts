import { describe, expect, it } from "vitest";
import { resolveLinkedCourseRow } from "../src/services/sheet-row-identity";

function makeRow(
  appId = "app-1",
  course = "Course A",
  tgId = "123456",
  format = "Electronic",
): string[] {
  const row = Array<string>(19).fill("");

  row[2] = tgId;
  row[5] = course;
  row[16] =
    `=HYPERLINK("https://example.com/applications/${appId}";"Open")`;
  row[18] = format;

  return row;
}

describe("safe sheet row identity", () => {
  it("accepts a verified saved row", () => {
    const expected = makeRow();

    expect(
      resolveLinkedCourseRow([expected], expected, 2),
    ).toEqual({
      kind: "matched",
      rowNumber: 2,
      moved: false,
    });
  });

  it("finds a moved row without trusting the old row number", () => {
    const expected = makeRow();
    const foreign = makeRow("app-2");

    expect(
      resolveLinkedCourseRow([foreign, expected], expected, 2),
    ).toEqual({
      kind: "matched",
      rowNumber: 3,
      moved: true,
    });
  });

  it("does not accept another application's row", () => {
    expect(
      resolveLinkedCourseRow(
        [makeRow("app-2")],
        makeRow("app-1"),
        2,
      ),
    ).toEqual({ kind: "missing" });
  });

  it("blocks duplicate matching rows", () => {
    const expected = makeRow();

    expect(
      resolveLinkedCourseRow([expected, expected], expected, 2),
    ).toEqual({
      kind: "ambiguous",
      rows: [2, 3],
    });
  });

  it("distinguishes courses within the same application", () => {
    const expected = makeRow("app-1", "Course A");
    const other = makeRow("app-1", "Course B");

    expect(
      resolveLinkedCourseRow([other, expected], expected, 2),
    ).toEqual({
      kind: "matched",
      rowNumber: 3,
      moved: true,
    });
  });

  it("blocks a mismatched Telegram ID", () => {
    expect(
      resolveLinkedCourseRow(
        [makeRow("app-1", "Course A", "999999")],
        makeRow(),
        2,
      ),
    ).toEqual({
      kind: "conflict",
      rows: [2],
    });
  });

  it("blocks a mismatched certificate format", () => {
    expect(
      resolveLinkedCourseRow(
        [makeRow("app-1", "Course A", "123456", "Physical")],
        makeRow(),
        2,
      ),
    ).toEqual({
      kind: "conflict",
      rows: [2],
    });
  });

  it("detects a shifted row without authorizing overwrite", () => {
    const expected = makeRow();
    const shifted = ["", "", "", ...expected];

    expect(
      resolveLinkedCourseRow([shifted], expected, 2),
    ).toEqual({
      kind: "shifted",
      rows: [2],
    });
  });

  it("blocks an ordinary row plus a shifted duplicate", () => {
    const expected = makeRow();
    const shifted = ["", "", ...expected];

    expect(
      resolveLinkedCourseRow(
        [expected, shifted],
        expected,
        2,
      ),
    ).toEqual({
      kind: "ambiguous",
      rows: [2, 3],
    });
  });

  it("refuses identification without an admin link", () => {
    const expected = makeRow();
    expected[16] = "";

    expect(
      resolveLinkedCourseRow([expected], expected, 2),
    ).toEqual({ kind: "invalid_identity" });
  });

  it("normalizes numeric Telegram IDs returned by Sheets", () => {
    const expected = makeRow();
    const actual: unknown[] = [...expected];
    actual[2] = 123456;

    expect(
      resolveLinkedCourseRow([actual], expected, 2),
    ).toEqual({
      kind: "matched",
      rowNumber: 2,
      moved: false,
    });
  });

  it("blocks identical course titles with conflicting formats", () => {
    const expected = makeRow();
    const other = makeRow(
      "app-1", "Course A", "123456", "Physical",
    );

    expect(
      resolveLinkedCourseRow([expected, other], expected, 2),
    ).toEqual({
      kind: "ambiguous",
      rows: [2, 3],
    });
  });
});