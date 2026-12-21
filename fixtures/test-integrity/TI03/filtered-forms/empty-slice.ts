// empty slice
const rows = [{ name: "a" }];
for (const r of rows.slice(0, 0)) {
  test(r.name, () => { expect(r).toBeTruthy(); });
}
