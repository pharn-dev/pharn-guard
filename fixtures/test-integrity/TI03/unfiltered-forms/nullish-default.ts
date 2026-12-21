// nullish-default
const rows = [{ name: "a" }];
for (const r of rows ?? []) { test(r.name, () => { expect(r).toBeTruthy(); }); }
