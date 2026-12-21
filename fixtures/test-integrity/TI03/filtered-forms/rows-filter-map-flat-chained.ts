// rows.filter(...).map(...).flat() chained
const rows = [{ name: "a" }];
for (const r of rows.filter(() => false).map((x) => x)) {
  test(r.name, () => { expect(r).toBeTruthy(); });
}
