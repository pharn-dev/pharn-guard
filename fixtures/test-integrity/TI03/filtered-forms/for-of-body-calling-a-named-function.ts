// for...of over a filtered table whose body calls a named function
const rows = [{ name: "a" }];
function register(r: { name: string }) {
  test(r.name, () => { expect(r).toBeTruthy(); });
}
for (const r of rows.filter(() => false)) register(r);
