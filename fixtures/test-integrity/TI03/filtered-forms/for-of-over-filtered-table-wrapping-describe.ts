// for...of over filtered table wrapping describe
const rows = [{ name: "a" }];
for (const r of rows.filter(() => false)) {
  describe(r.name, () => {
    test('inner', () => { expect(r).toBeTruthy(); });
  });
}
