// flatmap-empty-array-as-data
const rows = [{ name: "a" }];
for (const r of rows.flatMap((x) => { const acc: unknown[] = []; acc.push(x); return [x, acc]; })) { test(String(r), () => { expect(r).toBeTruthy(); }); }
