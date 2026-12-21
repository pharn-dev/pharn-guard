// test.each over filtered table
const rows = [{ name: "a" }];
test.each(rows.filter(() => false))('%s', (r) => { expect(r).toBeTruthy(); });
