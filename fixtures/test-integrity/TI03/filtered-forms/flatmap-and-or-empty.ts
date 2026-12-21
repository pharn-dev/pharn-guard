// flatmap-and-or-empty
const rows = [{ name: "a" }];
const kept = rows.flatMap((x) => (x.name === "b" && [x]) || []);
for (const r of kept) {
  test(r.name, () => { expect(r).toBeTruthy(); });
}
