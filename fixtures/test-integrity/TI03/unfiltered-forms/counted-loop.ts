// counted-loop
for (let i = 0; i < 3; i++) { test(`row ${i}`, () => { expect(i).toBeLessThan(3); }); }
