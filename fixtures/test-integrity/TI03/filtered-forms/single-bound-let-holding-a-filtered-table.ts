// single-bound let holding a filtered table
const rows = [{ name: "a" }];
let active = rows.filter(() => false);
for (const r of active) {
  test(r.name, () => { expect(r).toBeTruthy(); });
}
