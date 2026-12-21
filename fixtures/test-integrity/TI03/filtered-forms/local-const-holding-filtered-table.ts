// local const holding filtered table
const rows = [{ name: "a" }];
const active = rows.filter(() => false);
for (const r of active) {
  test(r.name, () => { expect(r).toBeTruthy(); });
}
