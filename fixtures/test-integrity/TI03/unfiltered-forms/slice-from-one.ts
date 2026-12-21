// slice-from-one
const rows = [{ name: "a" }];
for (const r of rows.slice(1)) { test(r.name, () => { expect(r).toBeTruthy(); }); }
