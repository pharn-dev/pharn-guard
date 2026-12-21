// flatMap used as a filter
const rows = [{ name: "a" }];
for (const r of rows.flatMap((x) => (isLinux ? [x] : []))) {
  test(r.name, () => { expect(r).toBeTruthy(); });
}
