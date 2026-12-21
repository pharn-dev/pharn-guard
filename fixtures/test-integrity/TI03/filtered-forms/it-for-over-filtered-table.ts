// it.for over filtered table
const rows = [{ name: "a" }];
it.for(rows.filter(() => false))('%s', (r) => { expect(r).toBeTruthy(); });
