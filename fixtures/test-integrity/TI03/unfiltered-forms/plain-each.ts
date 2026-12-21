// plain-each
const rows = [{ name: "a" }];
test.each(rows)('%s', (r) => { expect(r).toBeTruthy(); });
