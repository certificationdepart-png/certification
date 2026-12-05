export type RowIdentityResult =
  | { kind: "matched"; rowNumber: number; moved: boolean }
  | { kind: "missing" }
  | { kind: "ambiguous"; rows: number[] }
  | { kind: "shifted"; rows: number[] }
  | { kind: "conflict"; rows: number[] }
  | { kind: "invalid_identity" };

function normalize(value: unknown): string {
  return String(value ?? "").trim();
}

/**
 * Resolve an existing course row from a read-only worksheet snapshot.
 * The snapshot must start at A2 and include formulas from column Q.
 *
 * Never trust a saved row number without checking row ownership.
 * Never resolve multiple candidates automatically.
 */
export function resolveLinkedCourseRow(
  rows: readonly (readonly unknown[])[],
  expected: readonly unknown[],
  savedRowId: number | null,
): RowIdentityResult {
  const tgId = normalize(expected[2]);
  const courseTitle = normalize(expected[5]);
  const adminLink = normalize(expected[16]);
  const certFormat = normalize(expected[18]);

  if (
    expected.length !== 19 ||
    !tgId ||
    !courseTitle ||
    !certFormat ||
    !/^=HYPERLINK\(/i.test(adminLink)
  ) {
    return { kind: "invalid_identity" };
  }

  const candidates: Array<{
    rowNumber: number;
    offset: number;
    identityMatches: boolean;
  }> = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] ?? [];

    for (let offset = 0; offset + 16 < row.length; offset++) {
      if (
        normalize(row[offset + 16]) !== adminLink ||
        normalize(row[offset + 5]) !== courseTitle
      ) {
        continue;
      }

      candidates.push({
        rowNumber: i + 2,
        offset,
        identityMatches:
          normalize(row[offset + 2]) === tgId &&
          normalize(row[offset + 18]) === certFormat,
      });
    }
  }

  if (candidates.length === 0) {
    return { kind: "missing" };
  }

  if (candidates.length > 1) {
    return {
      kind: "ambiguous",
      rows: [...new Set(candidates.map(c => c.rowNumber))],
    };
  }

  const candidate = candidates[0];

  if (!candidate.identityMatches) {
    return {
      kind: "conflict",
      rows: [candidate.rowNumber],
    };
  }

  if (candidate.offset !== 0) {
    return {
      kind: "shifted",
      rows: [candidate.rowNumber],
    };
  }

  return {
    kind: "matched",
    rowNumber: candidate.rowNumber,
    moved: savedRowId !== candidate.rowNumber,
  };
}