// same-name-function-in-another-scope
const rows = [{ name: "a" }];
function register(r: { name: string }) {
  test(r.name, () => { expect(r).toBeTruthy(); });
}
export function wrap() {
  function register(r: { name: string }) {
    return r.name;
  }
  return rows.filter(() => false).map((r) => register(r));
}
register({ name: "first" });
