// counted-loop
const rows = [{ name: "a" }];
const suites = [{ cases: [{ name: "c" }] }];
for (let i = 0; i < 3; i++) { test(`row ${i}`, () => { expect(i).toBeLessThan(3); }); }
