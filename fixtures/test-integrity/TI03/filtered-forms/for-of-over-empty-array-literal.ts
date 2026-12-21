// for...of over empty array literal
const rows = [{ name: "a" }];
for (const r of []) {
  test('never', () => { expect(r).toBeTruthy(); });
}
