// nullish-default
const rows = [{ name: "a" }];
const suites = [{ cases: [{ name: "c" }] }];
for (const r of rows ?? []) { test(r.name, () => { expect(r).toBeTruthy(); }); }
