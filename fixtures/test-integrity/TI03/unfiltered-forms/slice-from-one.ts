// slice-from-one
const rows = [{ name: "a" }];
const suites = [{ cases: [{ name: "c" }] }];
for (const r of rows.slice(1)) { test(r.name, () => { expect(r).toBeTruthy(); }); }
