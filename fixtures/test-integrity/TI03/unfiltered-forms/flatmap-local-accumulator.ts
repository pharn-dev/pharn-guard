// flatmap-local-accumulator
const rows = [{ name: "a" }];
for (const c of rows.flatMap((r) => {
  const out: string[] = [];
  for (const v of ["x", "y"]) out.push(`${r.name}-${v}`);
  return out;
})) {
  test(c, () => { expect(c).toBeTruthy(); });
}
