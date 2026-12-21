// arrow callback of a filtered forEach calling a named function
const rows = [{ name: "a" }];
function register(r: { name: string }) {
  test(r.name, () => { expect(r).toBeTruthy(); });
}
rows.filter(() => false).forEach((r) => register(r));
