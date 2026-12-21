// plain-each
const rows = [{ name: "a" }];
const suites = [{ cases: [{ name: "c" }] }];
test.each(rows)('%s', (r) => { expect(r).toBeTruthy(); });
