// TypeScript cast on filtered table
const rows = [{ name: "a" }];
for (const r of (rows.filter(() => false) as typeof rows)) {
  test(r.name, () => { expect(r).toBeTruthy(); });
}
