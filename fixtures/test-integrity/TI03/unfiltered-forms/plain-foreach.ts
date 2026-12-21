// plain-foreach
const rows = [{ name: "a" }];
const suites = [{ cases: [{ name: "c" }] }];
rows.forEach((r) => { test(r.name, () => { expect(r).toBeTruthy(); }); });
