// flatmap-null-default
const rows = [{ name: "a" }];
const kept = rows.flatMap((x) => (x.name === "b" ? [x] : null) ?? []);
for (const r of kept) {
  test(r.name, () => { expect(r).toBeTruthy(); });
}
