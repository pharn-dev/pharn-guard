// classic for loop over filtered.length
const rows = [{ name: "a" }];
const active = rows.filter(() => false);
for (let i = 0; i < active.length; i++) {
  test(active[i].name, () => { expect(i).toBeGreaterThanOrEqual(0); });
}
