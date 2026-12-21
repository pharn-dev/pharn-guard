// flatmap-nullish-default
const suites = [{ cases: [{ name: "c" }] }];
for (const c of suites.flatMap((s) => s.cases ?? [])) { test(c.name, () => { expect(c).toBeTruthy(); }); }
