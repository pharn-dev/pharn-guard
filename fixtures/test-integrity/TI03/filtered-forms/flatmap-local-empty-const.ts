// flatmap-local-empty-const
const rows = [{ name: "a" }];
const kept = rows.flatMap((x) => {
  const none: typeof rows = [];
  return x.name === "b" ? [x] : none;
});
for (const r of kept) {
  test(r.name, () => { expect(r).toBeTruthy(); });
}
