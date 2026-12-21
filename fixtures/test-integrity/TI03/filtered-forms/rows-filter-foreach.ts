// rows.filter(...).forEach
const rows = [{ name: "a" }];
rows.filter(() => false).forEach((r) => {
  test(r.name, () => { expect(r).toBeTruthy(); });
});
