// classic for loop that never runs
const rows = [{ name: "a" }];
for (let i = 0; i < 0; i++) {
  test(`row ${i}`, () => { expect(i).toBe(0); });
}
