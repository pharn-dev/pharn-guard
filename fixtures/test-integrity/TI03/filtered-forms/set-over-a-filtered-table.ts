// Set over a filtered table
const rows = [{ name: "a" }];
for (const r of new Set(rows.filter(() => false))) {
  test(r.name, () => { expect(r).toBeTruthy(); });
}
