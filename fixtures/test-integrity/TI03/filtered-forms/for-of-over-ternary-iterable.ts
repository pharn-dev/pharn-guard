// for...of over ternary iterable
const rows = [{ name: "a" }];
for (const r of isLinux ? rows : []) {
  test(r.name, () => { expect(r).toBeTruthy(); });
}
