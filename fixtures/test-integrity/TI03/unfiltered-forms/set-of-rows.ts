// set-of-rows
const rows = [{ name: "a" }];
const suites = [{ cases: [{ name: "c" }] }];
for (const r of new Set(rows)) { test(r.name, () => { expect(r).toBeTruthy(); }); }
