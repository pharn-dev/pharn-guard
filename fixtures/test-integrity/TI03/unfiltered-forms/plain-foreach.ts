// plain-foreach
const rows = [{ name: "a" }];
rows.forEach((r) => { test(r.name, () => { expect(r).toBeTruthy(); }); });
