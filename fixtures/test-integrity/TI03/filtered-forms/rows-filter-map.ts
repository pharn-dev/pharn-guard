// rows.filter(...).map
const rows = [{ name: "a" }];
rows.filter(() => false).map((r) => test(r.name, () => { expect(r).toBeTruthy(); }));
