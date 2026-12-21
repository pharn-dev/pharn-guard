// helper-also-called-plainly
const rows = [{ name: "a" }];
function register(r: { name: string }) {
  test(r.name, () => { expect(r).toBeTruthy(); });
}
register({ name: "first" });
rows.filter(() => false).forEach((r) => register(r));
