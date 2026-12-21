// flatmap-duplicating
const rows = [{ name: "a" }];
for (const r of rows.flatMap((x) => [x, x])) { test(r.name, () => { expect(r).toBeTruthy(); }); }
