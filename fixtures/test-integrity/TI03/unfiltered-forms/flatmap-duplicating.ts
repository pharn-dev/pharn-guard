// flatmap-duplicating
const rows = [{ name: "a" }];
const suites = [{ cases: [{ name: "c" }] }];
for (const r of rows.flatMap((x) => [x, x])) { test(r.name, () => { expect(r).toBeTruthy(); }); }
