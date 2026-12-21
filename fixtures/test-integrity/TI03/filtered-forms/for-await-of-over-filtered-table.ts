// for await...of over filtered table
const rows = [{ name: "a" }];
async function run() {
  for await (const r of rows.filter(() => false)) {
    test(r.name, () => { expect(r).toBeTruthy(); });
  }
}
run();
