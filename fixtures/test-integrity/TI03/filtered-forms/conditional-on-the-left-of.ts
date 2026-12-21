// conditional on the left of ??
const rows = [{ name: "a" }];
for (const r of (isLinux ? null : rows) ?? []) {
  test(r.name, () => { expect(r).toBeTruthy(); });
}
