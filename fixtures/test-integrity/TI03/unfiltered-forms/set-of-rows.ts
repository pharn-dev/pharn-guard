// set-of-rows
const rows = [{ name: "a" }];
for (const r of new Set(rows)) { test(r.name, () => { expect(r).toBeTruthy(); }); }
