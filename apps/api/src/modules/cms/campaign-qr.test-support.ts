// The campaign QR's SVG read back into its module matrix (P-1177), for the unit and integration
// tests of the export.

/** The SVG's dark squares back into a matrix (`true` is dark). */
export const matrixOfSvg = (svg: string): boolean[][] => {
  const view = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
  const d = /<path fill="#0A0A0A" d="([^"]*)"/.exec(svg);
  if (!view || !d) throw new Error('not a campaign QR');
  const side = Number(view[1]) / 10;
  const matrix = Array.from({ length: side }, () => Array<boolean>(side).fill(false));
  for (const [, x, y] of d[1]!.matchAll(/M(\d+),(\d+)h10v10h-10z/g)) {
    matrix[Number(y) / 10]![Number(x) / 10] = true;
  }
  return matrix;
};
