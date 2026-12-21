// flatmap-nullish-default
const rows = [{ name: "a" }];
const suites = [{ cases: [{ name: "c" }] }];
for (const c of suites.flatMap((s) => s.cases ?? [])) { test(c.name, () => { expect(c).toBeTruthy(); }); }
